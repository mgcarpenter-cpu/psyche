# Sussuri chat session: the wording files

Everything Sussuri is told, and every fixed line it says, lives in this folder as plain text.
Change the wording here; no code needs to change. The code (api/_session.js) only holds the order.

- core.md            the short rules given to the model on every reply
- opening.md         the opening statement and the fixed lines at the start and the end
- safety.md          the safety check and the handover that replaces the reply when it triggers
- read.md            how a member message is read into structured data (never shown to the member)
- stage-0-start.md … stage-4-practise.md   one file of instructions per stage
- steps/             one file per step: its heading, its card, and what each reply in it must do
- feedback.md        the four feedback questions

How a file is laid out: lines of `name: value` at the top, then sections that start with `== name ==`.
`source:` lines are for Mark's reference only. They are never sent to the model or shown to a member.
Words in {curly brackets} are filled in by the code.
