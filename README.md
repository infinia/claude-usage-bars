# usage-bars

A Claude Code mod that shows your usage as one compact line above the prompt:

```
Cache ▬▬▬▬▬─ 42:10 ↻  |  Context ▬▬▬▬── 31%  |  Session ▬───── 8% 2h  |  Week ▬▬▬─── 40% 26h  |  $ 18.09
```

- **Cache**: time left on the prompt cache, counting down from an hour after each answer (shows `warm` while Claude is working, `cold` once it has expired)
- **Context**: how full this session's context window is
- **Session**: the 5-hour limit, with the time until it resets
- **Week**: the 7-day limit, with the time until it resets
- **Cost**: this window's running total, which carries over when you `/clear`

Bars turn amber at 70% and red at 90%. The labels shorten to initials when the window is narrow. Limit readings refresh every minute and are cached between sessions, so the band shows straight away. It is designed for the Claude desktop app and also works in the terminal.

## Install

At the prompt of a Claude Code terminal session:

```
/plugin install usage-bars --marketplace infinia/claude-usage-bars
```

Answer `y` to add the marketplace, then pick a scope (user scope loads it in every session).

From a shell:

```bash
claude plugin install usage-bars --marketplace infinia/claude-usage-bars
```

In the desktop app, where `/plugin` doesn't run: click **+** next to the prompt box, then **Plugins**, then **Add marketplace** with `infinia/claude-usage-bars`, then **Add plugin**.

## Use

`/usage_bars` shows or hides the band.

### Keeping the cache warm

On by default. Five minutes before the prompt cache expires, the mod re-sends the conversation with a one-line "reply ok" message. That reads the cache and restarts its hour, so your next message doesn't pay to rebuild it. The pings cost a cache read and a short reply, and they stop after 8 hours without a real answer. They can't run while the computer is asleep.

Click **↻** (lit when on) or type `/usage_bars warm` to turn it off or on; the choice is remembered.
