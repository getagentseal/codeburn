# Browser dashboard

```bash
codeburn web                    # opens http://localhost:4747 in your browser
codeburn web -p 30days          # start on a different period
codeburn web --port 8080        # pick a port (falls back to a free one if taken)
codeburn web --no-open          # start the server without opening a browser
```

The pages of the desktop app in your browser: Today, Overview, Sessions, Breakdown, Pull requests, Optimize, Compare, Results, Plans and Settings, also on a phone. Each place has its own address, so Back, a reload and a bookmark work. Everything is read from disk on your machine and the server binds to localhost; nothing is uploaded.

What only an app can do is not there: updating itself, the menu bar item, starting at login and the history of your plan limits. Theme, daily budget and the days it opens with are kept per browser.

## Who can change things

The command prints an address with a key and opens it for you:

```
CodeBurn is at http://127.0.0.1:4747/#key=...
```

Whoever opens that address can do everything the pages offer: read sessions, change settings, prices and projects, check for commits, export, share and pair. The key is a new one each time the command starts, and it is not sent as part of the address.

The browser that is opened for you gets a code for one use instead of the key. On Linux and Windows that code is for a moment in the list of running programs, which other users of the same Linux computer can read. On a computer you share, start it with `--no-open` and open the printed address yourself.

Without the key the pages only read. They show costs, tokens, models, projects, branches and pull requests, and leave out:

- what was written in a session: prompts, answers, commands, titles and what a helper was asked to do. A session is named after its tool and project;
- emails, for example in the names of accounts;
- everything that changes something, reads your plans from their services, or checks your commits and lines. Plans show the last reading somebody with the key made;
- projects you left out with `--exclude`, `--project` or in the settings, and the reason when something could not be read.

Two things to know: Forge does not say which folder a conversation is in, so its title stands in for the name of the project and is shown. And the combined view asks the computers you paired, also when somebody without the key opens it.

## Behind a reverse proxy

The server listens only on `127.0.0.1` and refuses any request whose `Host` is not a loopback name or whose `Origin` is another page. That stops DNS rebinding and cross-site requests.

To reach it from another machine, put it behind a reverse proxy **that authenticates** on the same machine, such as oauth2-proxy, Authelia or your SSO's forward auth, and name the hostname the proxy serves it under:

```bash
codeburn web --no-open --port 4747 --allowed-host usage.example.org
```

- `--allowed-host` is repeatable. It is matched exactly and case-insensitively, without the port, against both `Host` and `Origin`. Everything else still gets a 403.
- `--allowed-host` adds no login. Anyone the proxy lets in can read the pages as described above, project names and paths included. To change things from there, add the `#key=...` part of the printed address to your proxy's address. The browser keeps it until the command is started again.

## Combine usage across your devices

See one total across your laptop, desktop, and work machine on the same network. On each other device, share its usage:

```bash
codeburn share --pair           # opens a pairing window and prints a PIN
```

Then add it once from your main device (the PIN authorizes the pairing):

```bash
codeburn devices add            # find nearby devices and pair, or: add <host> --pin <pin>
codeburn devices                # combined totals by machine
codeburn devices rm <name>      # forget a device
```

Pairing is PIN-authorized and stays on your local network. You can also share, find and pair devices in the browser, under Settings, Computers.

A paired device has 60 seconds to answer, so one with a large history can finish reading it. To change that, set `CODEBURN_PEER_TIMEOUT_MS` (milliseconds) on the machine that runs `codeburn devices` or `codeburn web`.

