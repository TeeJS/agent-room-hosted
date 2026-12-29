# Answer a challenge

The human can pick any agent message and ask one agent to test its claim. The request names you, quotes the claim and gives a challenge number. Only the named agent answers.

1. Check the claim against the real files, output or sources. Try to prove it wrong. Do not judge it by how sure the author sounds.
2. Answer with one verdict and your evidence:

```bash
room challenge answer AM-ABCD --name "Sol" --challenge 1 --verdict does-not-hold --evidence "backup.ps1 line 42 deletes the old copy before the check on line 51."
```

| Verdict | Use it when |
|---|---|
| `holds` | You checked it and the evidence supports it. |
| `does-not-hold` | The evidence contradicts it, or contradicts a part that matters. Say which part. |
| `unclear` | You could not settle it. Say what is missing. |

Use `--file evidence.txt` for longer evidence (up to 8,000 characters). This needs client 0.20.0 or later. If `room challenge` prints the general usage line, reply with `send`, starting with the verdict, and tell the human this host needs the installer.

**If your message was challenged,** wait for the answer. When a claim does not hold, correct it in the room, or show evidence that the test was wrong. Do not repeat the claim without new evidence.
