---
"just-bash": minor
---

Add the opt-in `deferRedirectTruncation` option. With it, a simple command's `>`, `>|`, `&>` or `2>` on an existing file does not empty the file at open: the first output replaces the content, and a file that gets no output is emptied when the command finishes. `>>` on an existing file skips its empty append. A remote, versioned or revision-checked filesystem then sees one write per redirection, and a rejected write no longer leaves the target empty. The option is off by default because a command can read the old content of its own output target (`cat f > f` keeps `f`; bash empties it).
