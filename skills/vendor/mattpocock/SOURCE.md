# Where these skills come from

The folders next to this file are copies of Agent Skills from **Matt Pocock's skills**, kept byte for byte. They are never edited here: a
change is made by taking a newer upstream version, reviewing it, and updating `../../skills.lock.json` in the same commit
(`factory skills lock mattpocock --commit <sha>`).

| | |
| --- | --- |
| Repository | https://github.com/mattpocock/skills |
| Commit | `fe3b143d813e0d9f0b22531e4e4c5f239745d643` (2026-11-30) |
| Licence | MIT, Copyright (c) 2026 Matt Pocock |
| Copied | `skills/<group>/<name>/SKILL.md` and the `.md` files that skill links to and that stand alone |
| Not copied | `agents/openai.yaml` (Codex metadata), `scripts/` (a skill here may not ship a script) |

Only the skills a sandboxed investigator or coder can use are here: no human to answer, no network, no subagents. The reasons for each
inclusion and exclusion are in `../../README.md`.

`diagnosing-bugs` mentions `scripts/hitl-loop.template.sh`, a human-in-the-loop helper. It is not copied; the skill names it only as a last
resort, and the factory's agent has no human to drive.

The factory does not deliver these files as they are: the agent gets a copy whose frontmatter keeps only `name` and `description`.

## Licence text

MIT License

Copyright (c) 2026 Matt Pocock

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
