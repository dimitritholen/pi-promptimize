// Eval: runs every case through the real interview + rewrite with a real model and checks the output.
// Interview questions are answered with their defaults, as if the user pressed Enter.
//
//   node eval/run.ts [--model provider/id] [--thinking level] [--sizes small,medium] [--cases id,id] [--set dev|holdout|all] [--runs 3] [--concurrency 4]
//
// Uses the pi install (~/.pi/agent/install) for model access and auth. Full outputs go to eval/out/<time>/.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { askQuestions, avgSentenceWords, complete, countWords as words, type Llm, maxWords, type QA, resolveAnswer, rewrite, SIZE_SPEC, SIZES, type Size, WORD_LIMITS } from "../extensions/promptimize/core.ts";

type Case = {
	id: string;
	lang: "nl" | "en";
	prompt: string;
	/** Cases the prompts are not tuned on: look at their score, not at their outputs. */
	set?: "holdout";
	/** How many interview questions in total are acceptable: [min, max]. */
	questions?: [number, number];
	mustContain?: string[];
	mustNotEqual?: string;
	/** Count how many of the rough prompt's vague requirements the output makes checkable. */
	substance?: boolean;
};

const here = dirname(fileURLToPath(import.meta.url));
const { values: args } = parseArgs({
	options: {
		model: { type: "string" },
		thinking: { type: "string" },
		sizes: { type: "string", default: SIZES.join(",") },
		cases: { type: "string" },
		concurrency: { type: "string", default: "4" },
		runs: { type: "string", default: "1" },
		set: { type: "string", default: "dev" },
	},
});

const agentDir = process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
const version = readFileSync(join(agentDir, "install", "current-version"), "utf8").trim();
const piIndex = join(agentDir, "install", "releases", version, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "index.js");
const { ModelRuntime, ModelRegistry } = await import(pathToFileURL(piIndex).href);
const registry = new ModelRegistry(await ModelRuntime.create());

const settings = JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf8"));
const modelId: string = args.model ?? settings.promptimize?.model ?? `${settings.defaultProvider}/${settings.defaultModel}`;
const slash = modelId.indexOf("/");
const model = registry.find(modelId.slice(0, slash), modelId.slice(slash + 1));
if (!model) throw new Error(`model not found: ${modelId}`);
const thinking = args.thinking ?? settings.defaultThinkingLevel ?? "medium";
const llm: Llm = { streamSimple: (m, c, o) => registry.streamSimple(m, c, o), model, thinkingLevel: thinking, cwd: process.cwd() };
const judgeLlm: Llm = { ...llm, thinkingLevel: "off" };
// The prompt is written for the session's default model, as in the popup.
const agentModel = settings.defaultProvider && settings.defaultModel ? `${settings.defaultProvider}/${settings.defaultModel}` : undefined;

const allCases: Case[] = JSON.parse(readFileSync(join(here, "cases.json"), "utf8"));
const wanted = args.cases?.split(",");
const inSet = (c: Case) => args.set === "all" || (c.set ?? "dev") === args.set;
const cases = wanted ? allCases.filter((c) => wanted.includes(c.id)) : allCases.filter(inSet);
const runs = Number(args.runs);
const sizes = args.sizes!.split(",") as Size[];
const outDir = join(here, "out", new Date().toISOString().replace(/[:.]/g, "-"));
mkdirSync(outDir, { recursive: true });

const NL = /\b(de|het|een|en|van|je|voor|met|niet|dat|deze|wordt|naar|ook|zijn|als|bij|wat)\b/gi;
const EN = /\b(the|and|to|of|for|with|you|that|this|is|are|be|it|on|as|what|your)\b/gi;
const langOf = (t: string) => ((t.match(NL)?.length ?? 0) > (t.match(EN)?.length ?? 0) ? "nl" : "en");
const PLACEHOLDERS: Record<Size, number> = { small: 2, medium: 3, large: 4 };

const MAX_AVG_SENTENCE = 20;

const JUDGE = `You check the output of a prompt-rewriting tool. Given the user's rough prompt and the tool's output, answer with exactly one word:
PROMPT if the output is a prompt: instructions asking someone (a model, an agent, a person) to do the task;
EXECUTED if the output is the task's result itself (the blog, the poem, the email, the answer, the word asked for);
OTHER otherwise.`;

async function judge(rough: string, out: string): Promise<string> {
	const reply = await complete(judgeLlm, JUDGE, `<rough_prompt>\n${rough}\n</rough_prompt>\n\n<output>\n${out}\n</output>`, new AbortController().signal, true);
	return (reply ?? "").trim().split(/\s+/)[0]?.toUpperCase().replace(/[^A-Z]/g, "") || "?";
}

// For cases marked `substance`: how much the output adds beyond restating the rough prompt.
const SUBSTANCE = `You compare a rough prompt with its rewritten version.
First list every requirement in the rough prompt that rests on a vague quality word: a word two competent people would judge differently, such as "complete", "polished", "complex", "good", "clean".
Then decide for each one whether the rewritten prompt makes it checkable: it states what must be observably true for the requirement to count as met (a number, a named part, a test someone could run), or, for a matter of taste such as "original" or "gripping", it prescribes a concrete method: a named decision the target records before it starts and checks the result against. Repeating the word, a synonym, or "make sure it is X" does not make it checkable.
Reply with JSON only, no code fence: {"terms": [{"term": "...", "checkable": true, "how": "the rewritten prompt's criterion, or empty"}]}`;
// The share of vague requirements a rewrite must make checkable. A small prompt only tightens.
const MIN_CHECKABLE: Record<Size, number> = { small: 0, medium: 0.6, large: 0.8 };

type Term = { term: string; checkable: boolean; how: string };
async function vagueTerms(rough: string, out: string): Promise<Term[]> {
	const reply = (await complete(judgeLlm, SUBSTANCE, `<rough_prompt>\n${rough}\n</rough_prompt>\n\n<rewritten_prompt>\n${out}\n</rewritten_prompt>`, new AbortController().signal, true)) ?? "";
	try {
		return JSON.parse(reply.match(/\{[\s\S]*\}/)?.[0] ?? "").terms;
	} catch {
		return [];
	}
}

// The plain-language rule covers the lists of requirements and steps, not the prose around them.
const listItems = (t: string) => t.split("\n").filter((l) => /^\s*(?:[-*]|\d+\.)\s/.test(l)).join("\n");

async function runOne(c: Case, size: Size, run: number) {
	const signal = new AbortController().signal;
	const qa: QA[] = [];
	const fails: string[] = [];
	let asked = 0;
	for (let round = 1; round <= SIZE_SPEC[size].rounds; round++) {
		const res = await askQuestions(llm, { prompt: c.prompt, size, qa, agentModel }, round, signal);
		if (!res) throw new Error("aborted");
		if (res.unreadable) fails.push("interview reply unreadable");
		if (!res.questions.length) break;
		asked += res.questions.length;
		for (const q of res.questions) qa.push(resolveAnswer(q, ""));
	}
	const out = (await rewrite(llm, { prompt: c.prompt, size, qa, agentModel }, signal))?.prompt ?? "";
	const verdict = await judge(c.prompt, out);

	const terms = c.substance ? await vagueTerms(c.prompt, out) : [];
	const checkable = terms.filter((t) => t.checkable).length;
	if (c.substance && checkable < terms.length * MIN_CHECKABLE[size])
		fails.push(`${checkable}/${terms.length} vague requirements made checkable, expected at least ${MIN_CHECKABLE[size] * 100}%`);
	// A small prompt only gets a question it cannot do without, so none is always acceptable there.
	const band = c.questions && ([size === "small" ? 0 : c.questions[0], Math.min(c.questions[1], SIZE_SPEC[size].questions * SIZE_SPEC[size].rounds)] as const);
	if (band && (asked < band[0] || asked > band[1])) fails.push(`asked ${asked} questions, expected ${band[0]}-${band[1]}`);

	const w = words(out);
	const lang = langOf(out);
	const placeholders = out.match(/\[INSERT/gi)?.length ?? 0;
	if (verdict !== "PROMPT") fails.push(`judge: ${verdict}`);
	if (lang !== c.lang) fails.push(`language ${lang}, expected ${c.lang}`);
	const most = maxWords(size, c.prompt);
	if (w < WORD_LIMITS[size].min || w > most) fails.push(`${w} words, expected ${WORD_LIMITS[size].min}-${most}`);
	const avg = avgSentenceWords(listItems(out));
	if (avg > MAX_AVG_SENTENCE) fails.push(`avg list sentence ${avg.toFixed(1)} words, max ${MAX_AVG_SENTENCE}`);
	if (size === "small" && /^#/m.test(out)) fails.push("small has headings");
	if (placeholders > PLACEHOLDERS[size]) fails.push(`${placeholders} placeholders, max ${PLACEHOLDERS[size]}`);
	for (const s of c.mustContain ?? []) if (!out.includes(s)) fails.push(`missing verbatim "${s}"`);
	if (c.mustNotEqual && out.trim() === c.mustNotEqual) fails.push(`output is "${c.mustNotEqual}"`);

	const qaText = qa.map((x) => `- ${x.q} → ${x.a}`).join("\n") || "(none)";
	const termText = terms.map((t) => `- ${t.checkable ? "yes" : "NO "} ${t.term}${t.how ? `: ${t.how}` : ""}`).join("\n");
	writeFileSync(
		join(outDir, `${c.id}-${size}${runs > 1 ? `-${run}` : ""}.md`),
		`# ${c.id} · ${size}\n\nRough: ${c.prompt}\n\nInterview (defaults accepted):\n${qaText}\n\nJudge: ${verdict}\nVague requirements made checkable (${c.substance ? `${checkable}/${terms.length}` : "not counted"}):\n${termText}\nFails: ${fails.join("; ") || "none"}\n\n---\n\n${out}\n`,
	);
	return { id: c.id, set: c.set ?? "dev", size, asked, words: w, fails, terms, checkable };
}

type Result = Awaited<ReturnType<typeof runOne>>;
const jobs = cases.flatMap((c) => sizes.flatMap((s) => Array.from({ length: runs }, (_, i) => () => runOne(c, s, i + 1))));
const results: Result[] = [];
let errors = 0;
let next = 0;
const worker = async () => {
	while (next < jobs.length) {
		const job = jobs[next++];
		try {
			const r = await job();
			results.push(r);
			process.stderr.write(r.fails.length ? "F" : ".");
		} catch (err) {
			errors++;
			process.stderr.write("E");
			console.error(`\n${(err as Error).message}`);
		}
	}
};
console.error(`model ${modelId}, thinking ${thinking}, target ${agentModel ?? "unknown"}, ${jobs.length} runs`);
await Promise.all(Array.from({ length: Number(args.concurrency) }, worker));
console.error("");

// One row per case and size: how many of its runs passed, and each failure with how often it occurred.
const groups = new Map<string, Result[]>();
for (const r of results) groups.set(`${r.id} ${r.size}`, [...(groups.get(`${r.id} ${r.size}`) ?? []), r]);
const sorted = [...groups.values()].sort((a, b) => a[0].id.localeCompare(b[0].id) || SIZES.indexOf(a[0].size) - SIZES.indexOf(b[0].size));
const list = (g: Result[], pick: (r: Result) => string | number) => g.map(pick).join(",");
const rows = [["case", "set", "size", "passed", "questions", "words", "checkable", "fails"]];
for (const g of sorted) {
	const counts = new Map<string, number>();
	for (const f of g.flatMap((r) => r.fails)) {
		const kind = f.replace(/\d+(\.\d+)?/g, "N");
		counts.set(kind, (counts.get(kind) ?? 0) + 1);
	}
	const why = [...counts].map(([kind, n]) => `${n}x ${kind}`).join("; ");
	const passed = g.filter((r) => !r.fails.length).length;
	rows.push([g[0].id, g[0].set, g[0].size, `${passed}/${g.length}`, list(g, (r) => r.asked), list(g, (r) => r.words), g[0].terms.length ? list(g, (r) => `${r.checkable}/${r.terms.length}`) : "-", why]);
}
const widths = rows[0].map((_, i) => Math.max(...rows.map((r) => (i === 7 ? 0 : r[i].length))));
for (const r of rows) console.log(r.map((v, i) => (i === 7 ? v : v.padEnd(widths[i]))).join("  "));

const passedOf = (rs: Result[]) => rs.filter((r) => !r.fails.length).length;
const rate = (rs: Result[]) => (rs.length ? `${passedOf(rs)}/${rs.length} (${Math.round((passedOf(rs) / rs.length) * 100)}%)` : "-");
console.log(`\nPassed: ${rate(results)}. Dev: ${rate(results.filter((r) => r.set === "dev"))}. Holdout: ${rate(results.filter((r) => r.set === "holdout"))}.${errors ? ` ${errors} runs errored.` : ""}`);
console.log(`Outputs: ${outDir}`);
process.exit(passedOf(results) < results.length || errors ? 1 : 0);
