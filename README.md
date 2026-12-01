# pi-promptimize

`/promptimize` for the [pi coding agent](https://github.com/earendil-works/pi): a popup where you type a rough prompt, pick a size and get an optimized prompt back, after a short interview when the prompt leaves real gaps.

## Install

```bash
pi install git:github.com/dimitritholen/pi-promptimize
```

The repo is private: git on that machine needs access to it (`gh auth login` + `gh auth setup-git`, or an SSH key).

## Use

Open the popup with `/promptimize [text]` or `alt+p` (`alt+p` only when your terminal sends Option as Alt).

1. **Compose.** The top row shows the model that writes the prompt: Shift+Tab to it, ←/→ switches, Enter opens a list you can filter by typing (same models as `/model`). Type the rough prompt, choose a size and, if the prompt refers to the conversation ("fix that", "the same for X"), tick *Include recent session context*.
   - **Small:** terse, 1 to 6 lines.
   - **Medium:** compact Markdown sections, about 100 to 250 words.
   - **Large:** a complete prompt of about 300 to 700 words with role, approach, constraints, a self-check and an output contract.

   The size sets how much is added. A rough prompt that is already long may grow beyond these ranges; a result over the limit is shortened once.
2. **Interview.** When the prompt leaves decisions open that only you can make and that change the result, the model asks questions first, each with a suggested default. A clear prompt gets none. Budget: small 2 questions in 1 round, medium 3 in up to 2 rounds, large 4 in up to 3 rounds. Enter answers; an empty Enter takes the default; `-` skips; Tab takes the defaults for the rest and generates.
3. **Review.** The popup shows the result, and above it what the model thinks you are after. If that reading is off, press `g`, type what you are after and press Enter: the prompt is written again from your words. Enter puts the result in pi's editor; `r` regenerates; ←/→ or 1-3 switches size (keeps your answers); `e` goes back to edit the prompt; ↑/↓ scrolls.

The model first works out the goal behind your words, then writes a new prompt from that goal instead of rearranging your text. Vague requirements ("polished", "complete") get a minimum bar the target can check; matters of taste ("original") get a working method. The prompt is written for a coding agent working in the current directory and running the session's model, unless your prompt clearly targets something else. What the agent can look up becomes an instruction to look it up; only what you alone know and the result cannot do without becomes an `[INSERT X]` placeholder.

Keys in the compose step: Tab moves between fields, ←/→ or 1-3 picks the size, Space toggles the context box, Shift+Enter adds a newline, Esc cancels a running request or closes the popup. The popup remembers your last model, size, context choice and unfinished prompt until pi restarts.

## Settings

In `~/.pi/agent/settings.json` (or a project's `.pi/settings.json`):

```json
"promptimize": {
  "model": "anthropic/claude-opus-5-5",
  "includeContext": false
}
```

- `model`: the model the popup starts with, as `provider/id`. Default: the session's model. A model you pick in the popup wins until pi restarts. Unknown ids fall back to the session model with a warning.
- `includeContext`: the default of the context box. Default `false`; it costs tokens.

It uses the session's thinking level; the interview call is capped at low. If a model rejects the thinking level, the call is retried once without it.

## Test

```bash
npm test            # unit tests, no model calls
npm run eval        # real model: 11 rough prompts × 3 sizes, checked automatically
```

The eval answers interview questions with their defaults and checks per output: that it is a prompt and not the task's result (a judge call), language, length per size, number of placeholders, verbatim details, sentence length in the lists, and a number of interview questions within the range the case allows. For cases marked `substance` a judge call counts how many of the rough prompt's vague requirements the output makes checkable. Options: `--model provider/id`, `--thinking level`, `--sizes small,medium`, `--cases id,id`, `--concurrency n`, `--runs n` (repeat each case and show how many runs passed), `--set dev|holdout|all` (the holdout cases are not used for tuning the prompts). Full outputs go to `eval/out/` (git-ignored). A full run makes about 120 model calls.
