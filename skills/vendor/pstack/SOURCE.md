# Where these skills come from

The folders next to this file are copies of Agent Skills from **pstack**, kept byte for byte. They are never edited here: a change
is made by taking a newer upstream version, reviewing it, and updating `../../skills.lock.json` in the same commit.

| | |
| --- | --- |
| Mirror | https://github.com/backnotprop/pstack (standalone mirror of cursor/plugins/pstack by Poteto) |
| Upstream | https://github.com/cursor/plugins/tree/main/pstack |
| Commit | `9e1b31e7a05b8ce1fa67f581bdcee5868e671643` (2026-12-02) |
| Licence | MIT, Copyright (c) 2026 Lauren Tan |
| Copied | `skills/<name>/SKILL.md` and, where a skill has them, `skills/<name>/references/*.md` |
| Not copied | `agents/openai.yaml` (Codex metadata), any script, any data file: the factory delivers instructions only |

Only the skills the factory's sandboxed investigator and coder can use are here. The rest of pstack is left out on purpose; the
reasons are in `../../README.md`.

The factory does not deliver these files as they are. A skill's frontmatter can carry fields Claude Code acts on (`allowed-tools`,
hooks, a model override), so the agent gets a rewritten copy with only the name and the description. The body is unchanged.

## Added in Ticket Factory Lite

`create-verification-skill` (with `references/feature-map-example/`) was copied byte for byte from the mirror at commit
`f9979ee91521` (2026-12-07), same licence. It is offered to the onboarding agent only. The factory uses its method (how to
find out how an application is launched, driven and observed, and to prove the result before handing it over) and
redirects its output: the agent returns a proposed profile and journeys for the factory repository, and writes no skill
and no script into the target repository. `agents/openai.yaml` was not copied.

## Licence text

MIT License

Copyright (c) 2026 Lauren Tan

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
