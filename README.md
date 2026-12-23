# Skerry Browser

A modern web browser that runs in a web page. It has two parts:

| Part | What it is | Where it runs |
| --- | --- | --- |
| **Frontend** | Tabs, address bar, bookmarks, history, settings, new-tab page. Plain HTML, CSS and JavaScript. | GitHub Pages, or any web host |
| **Engine** | Real Chromium. It opens the websites and sends picture and sound to the frontend. | GitHub Codespaces, your computer, or a server |

GitHub Pages only hosts files. It cannot run Chromium, which is why the engine is separate.

| | Frontend only | With the engine |
| --- | --- | --- |
| Tabs, bookmarks, history, settings | Yes | Yes |
| Websites | Only sites that allow embedding | Any normal website |
| Google, YouTube, GitHub and similar | Open in a normal tab | Open inside Skerry |
| Sound, downloads, uploads | Handled by your own browser | Yes |
| Private tabs with separate cookies | Partly | Yes |
| VPN | No | Yes, with a file from a VPN company |

## Files

```
index.html              the page
style.css               the design
script.js               the browser interface
assets/                 logo and app details
README.md               this guide
.nojekyll               tells GitHub Pages to publish the files as they are
docker-compose.yml      starts the engine with Docker
.devcontainer/          starts the engine in GitHub Codespaces
manager/                source code of Skerry Manager for Windows
backend/
  server.js             web server, access token, messages
  session.js            one person's browser
  people.js             who is invited
  engine.js             controls Chromium: tabs, picture, sound, input, downloads
  guard.js              keeps browsing away from private network addresses
  vpn.js, get-vpn.js    the optional VPN
  get-adblock.js        downloads the ad blocker
  blocklist.js, get-blocklist.js   blocked websites
  movies.js             keeps and plays your own movie files
  away.js               auto-clear when you are away
  page-script.js        makes dropdown lists work in a streamed page
  test.js               automated tests
  start.sh, Dockerfile, package.json, package-lock.json
```

The frontend has no dependencies. The engine uses two free npm packages: `puppeteer-core` (controls Chromium) and `ws` (WebSockets).

---

## 1. Upload to GitHub

1. Unzip the project.
2. On [github.com](https://github.com), choose **+**, then **New repository**. Name it, for example, `skerry-browser`. Choose **Public** (free GitHub Pages needs it) and press **Create repository**.
3. Press **uploading an existing file**.
4. Open the unzipped folder, select **everything inside it**, and drag it onto the page.
   Names that start with a dot are hidden. Show them first: on Mac press `Cmd+Shift+.`, on Windows use **View > Show > Hidden items**.
5. Press **Commit changes**.

`index.html` must be at the top level of the repository, not inside another folder.

Or with Git:

```bash
cd skerry-browser
git init -b main
git add .
git commit -m "Add Skerry Browser"
git remote add origin https://github.com/YOUR-NAME/skerry-browser.git
git push -u origin main
```

## 2. Turn on GitHub Pages

1. In the repository, open **Settings**, then **Pages**.
2. Under **Source**, choose **Deploy from a branch**.
3. Choose **main** and **/ (root)**, then **Save**.
4. After a minute or two, open `https://YOUR-NAME.github.io/skerry-browser/`.

## 3. Start the engine

### Option A: GitHub Codespaces (easiest)

1. In your repository press **Code**, then **Codespaces**, then **Create codespace on main**.
2. Wait a few minutes for the first setup.
3. The terminal prints a private link ending in `#token=…`. Open it. That is the whole browser, already connected.

Lost the link, or something is not working? Run `bash backend/start.sh` in the terminal. It installs anything missing, starts the engine if it is not running, and prints the link.

Codespaces has a free monthly allowance and stops when idle. **Stop the codespace when you finish** so you do not use it up. GitHub intends Codespaces for developing and testing the project in the repository, so read [GitHub's terms](https://docs.github.com/en/site-policy/github-terms/github-terms-for-additional-products-and-features#codespaces). For everyday browsing use option B or your own server.

### Option B: your computer or server, with Docker

Install [Docker](https://docs.docker.com/get-docker/), then in the project folder:

```bash
docker compose up -d --build
docker compose logs skerry
```

Open the link shown in the log.

### Option C: Linux without Docker

You need Node.js 20 or newer. On Debian:

```bash
sudo apt install chromium chromium-sandbox xvfb pulseaudio pulseaudio-utils
cd backend
npm ci
npm start
```

On Ubuntu the `chromium` package is a Snap, which may not work here. Install Google Chrome instead; Skerry finds it.

## 4. Connect GitHub Pages to the engine

You can always open the engine's own link and skip this step. To use your GitHub Pages address instead:

1. **Give the engine an `https://` address.** Browsers block a secure page from using an insecure engine.
   - **Codespaces:** open the **Ports** tab, right-click port 8080, choose **Port Visibility**, then **Public**. Copy the address. The access token now protects your engine, so never share it.
   - **Your own server:** put a web server with a certificate in front. With [Caddy](https://caddyserver.com) the whole configuration is:
     ```
     browser.example.com {
         reverse_proxy 127.0.0.1:8080
     }
     ```
2. In Skerry open the **menu**, then **Connect an engine**. Enter the address and the token.
3. Recommended: set `ALLOWED_ORIGINS=https://YOUR-NAME.github.io` on the engine, so that no other website can connect to it.

## 5. Let friends use it

You run one engine and your friends open a link. They need no GitHub account and no codespace.

1. Make the engine reachable. In Codespaces: **Ports** tab, port 8080, **Port Visibility**, **Public**. GitHub may set it back to private when the codespace restarts.
2. In Skerry open the **menu**, then **Invite a friend**. Type their name and send them the link it makes.
3. To see or remove people, open **Settings**, then **Friends**.

Everyone gets a separate Chromium with their own tabs, logins and downloads. Before you invite anyone, know that:

- **The engine must be running** while they use it, and it uses *your* Codespaces hours.
- **Websites see your engine's address** for everything your friends do. Only invite people you trust.
- **You control the engine**, so your friends must trust you too: you could technically see their data.
- **Memory is limited.** Up to 3 people can be connected at once by default (`MAX_PEOPLE`). You can always connect. For more people, use a bigger machine.
- **GitHub's terms** say Codespaces is for developing the project, not for hosting a service for others. For regular use by several people, run the engine on your own computer or a server (option B).

### Friends, chat and screen sharing

Everyone who signed in with Google gets a **Friends** button at the top. Press **Add friend**, and once the other person accepts you can chat and share your screen.

- Chats are saved on your engine's computer (`chats/`, the last 500 messages per pair), so messages arrive later if someone is offline. Whoever runs the engine could read them. Removing a friend deletes the chat for both.
- Shared screens go through the engine and are never saved. Friends do not learn each other's internet address. If a connection is too slow, pictures are skipped so that it stays live.
- Sharing needs Chrome, Edge or Brave on a computer. Phones can watch, but phone browsers do not let websites share the screen. Sound is only shared if the browser offers it: for a tab, or for the whole screen on Windows.

## 6. Skerry Manager for Windows

`Skerry-Manager.exe` shows whether Skerry is up, what is not working and how many people are on. It has two choices:

- **On this computer:** sets Skerry up on your PC and gives you Start, Stop and Restart. It needs [Docker Desktop](https://www.docker.com/products/docker-desktop/), and contains everything else. The first start takes several minutes.
- **Somewhere else:** watches a Skerry in a codespace or on a server, using its address and your own access token.

You can also invite and remove friends. **Friends outside your home** gives a home Skerry a temporary public address through Cloudflare. The address changes each time sharing starts, so friends then need a new link. For a permanent address, use your own domain.

Closing the manager does not stop Skerry. The manager never shows what anyone is browsing. Windows may warn about it because the file is not signed.

**Updates:** when a new version is out, the manager shows **An update is ready** at the top. Press **Update** and it replaces itself, then restarts Skerry with the new version. You can also press **Check for updates**. To find out, it asks GitHub about every 20 minutes while it is open and sends nothing about you or your browsing. A download is only used if it matches the fingerprint published with it.

To build it yourself, install [Go](https://go.dev) and run `bash manager/build.sh`. To publish an update, put `Skerry-Manager.exe` and `version.json` from `manager/dist` together on the `download` branch. The text in `manager/whats-new.txt` is shown to the user.

### Engine settings

Set these as environment variables, or in a `.env` file next to `docker-compose.yml` for the ones listed there.

| Variable | Meaning | Default |
| --- | --- | --- |
| `ACCESS_TOKEN` | Your own token, 16 characters or more | Made for you, kept in `backend/data/token` |
| `ALLOWED_ORIGINS` | Websites that may connect, separated by commas | Any, with the token |
| `PORT`, `HOST` | Where the engine listens | `8080`, `0.0.0.0` |
| `DATA_DIR` | Where cookies and downloads are kept | `backend/data` |
| `IDLE_MINUTES` | Closes Chromium after nobody is connected | `15` |
| `MAX_PEOPLE` | How many browsers may run at once | `3` |
| `CHROMIUM_PATH`, `CHROMIUM_ARGS` | Another Chromium, or extra flags | |
| `ALLOW_PRIVATE_NETWORK` | `1` allows typing addresses such as `localhost` | Off |
| `CHROMIUM_NO_SANDBOX` | See “Sandbox” | Off |

---


### Sign in with Google (optional)

You and your friends can sign in with a Google account instead of keys. Google needs to know your Skerry first, which is free:

1. Open <https://console.cloud.google.com/auth/clients> with your own Google account and make a project, for example `Skerry`.
2. If it asks, press **Get started**: app name `Skerry`, your email address, **External**, then create it.
3. Press **Create client**, choose **TVs and Limited Input devices**, and create it. Copy the **client ID** and the **client secret**. The secret is a password: do not put it in this repository.
4. Under **Branding**, fill in the home page and `privacy.html` addresses of your GitHub Pages site, add its domain (`<name>.github.io`) and save. Then press **Publish app** under **Audience**. Without publishing, add each friend's Google address there as a test user.
5. In Skerry open **Settings, Google sign-in, Set up**, paste both, then press **Sign in with Google**.

From then on a friend opens the invite link once and signs in. On other devices they only need their Google account. An account that was not invited is refused. Your key keeps working, so you cannot be locked out.

Skerry asks Google for the account's number and email address only. Both are saved in `accounts.json` on your engine's computer, next to the client secret. Google learns that the account uses your Skerry. It does not get bookmarks or browsing from Skerry. Requests to Google go through the VPN when it is on.

## 3D pages and games

Web games run on the engine. When a game takes control of the mouse:

- **On a computer:** your mouse is captured. Press **Esc** to get it back.
- **On a phone:** buttons appear. Drag to look, tap to click, hold to dig. Turn the phone sideways. **Leave** gives control back.

3D is drawn by the engine's processor, not a graphics card, so expect a low frame rate in bigger games. If it is slow, choose **Settings > Picture quality > Low** and make the window smaller.

## Blocked websites

Adult websites are always blocked for everybody who uses the engine, in private tabs too. There is no setting for it. The list of about 64,000 sites comes from [StevenBlack/hosts](https://github.com/StevenBlack/hosts) (MIT) and is downloaded during installation. Google, Bing and DuckDuckGo are reached through the servers they offer for forced SafeSearch.

- Websites are blocked as a whole, not single pictures or pages. Social media and other search engines can still show adult content, and SafeSearch can miss things.
- To block more sites or allow one, put a file named `blocklist.json` in the engine's data folder and restart it: `{ "sites": ["example.com"], "allowed": ["example.org"] }`
- New sites are missed until the version in `backend/get-blocklist.js` is updated.
- It does not work without an engine. With `ALLOW_PRIVATE_NETWORK` or your own proxy, only addresses you type are checked and SafeSearch is not forced.

## My movies

Open **My movies** from the menu or the new tab page and choose **Add movies**. The files are copied to your engine (`movies` in its data folder), so you can watch them from any of your devices, and Skerry remembers where you stopped. Only the owner can see or add them. Clearing cookies or auto-clear does not delete them.

- MP4 with H.264 video works almost everywhere. MOV, WebM and MKV depend on the browser you watch in. Skerry does not convert files.
- If adding is interrupted, choose the same file again and it carries on.
- A codespace has little space and stops after a while without activity, so your own computer suits movies better.

Only add movies you are allowed to copy.

## Ad blocker

The engine comes with [uBlock Origin Lite](https://github.com/uBlockOrigin/uBOL-home) (GPL-3.0), which is downloaded during installation. It is on by default, also in private tabs. Turn it off under **Settings > Privacy** if a site does not work. It does not run without an engine. Some ads can still get through, and its filter lists only change when the version in `backend/get-adblock.js` does.

## VPN

**Settings → VPN** sends all regular and private browsing on the engine through a VPN, for you and your friends, so websites see the VPN's address. This matters most when the engine runs at home. In a codespace, websites already see GitHub's address.

1. Get a WireGuard file from a VPN company. [Proton VPN](https://protonvpn.com/support/wireguard-configurations/) offers one on its free plan.
2. In Skerry open **Settings → VPN → Set up**, choose the file and press **Connect**.
3. Wait for **Connected**. Skerry shows it only after a website, asked through the tunnel, reports a different address from your engine's own.

If the VPN stops, pages stop loading. They never go around it, also after a restart. Website names are looked up inside the tunnel. To compare addresses, Skerry asks api.ipify.org (or ipinfo.io) once through the VPN and once without it.

- The VPN company can see which sites are visited, and your own address.
- It covers Skerry only, not the rest of the computer, and not pages you open outside Skerry.
- The tunnel is [wireproxy](https://github.com/windtf/wireproxy) (ISC licence), downloaded during setup.

## Privacy

- No analytics, ads or trackers. History stays in your browser's storage.
- **Bookmarks and settings** are also saved on your engine's computer (`saved.json` in each person's folder), so they are there on every device where that person connects. Whoever runs the engine could read them. Removing a friend deletes theirs. **Reset Skerry** deletes your copy too. Without an engine they stay in your browser only.
- The engine does not log or store visitors' IP addresses and never passes them to websites.
- The browser you open Skerry in only records Skerry's own address and the title "Skerry" in its history, and the engine keeps no list of visited sites. Skerry's own history list is separate: turn it off under **Settings > Privacy**. Pages opened in a normal tab are recorded as usual.
- **Clear everything when I am away** (Settings, off at first) deletes your history, open tabs, site logins and downloads once Skerry has been closed or in the background for the time you choose. The engine clears its part on time, or when it next starts. Each device clears its own history when Skerry is next opened there.
- **Get new token** (Settings) replaces your access token without the terminal and shows you the new one. If Skerry Manager runs your engine, use **New token** there.
- The engine blocks third-party cookies, which advertisers use to follow people between websites. A few embedded sign-ins may need the site opened directly.
- With an engine on another computer, sites see its address. On your own computer, they see yours, as usual.
- With an engine connected, search suggestions send what you type in regular tabs to your search engine. Turn this off in Settings.
- All your `YOUR-NAME.github.io` projects share one storage area. Do not publish code you do not trust under the same account.

## What does not work, and why

| Limit | Reason | Instead |
| --- | --- | --- |
| Many sites stay blank without the engine | They forbid embedding, for security | Connect the engine, or open the site outside |
| Clearing cookies without the engine | A web page may not delete other sites' cookies | Use your own browser's settings |
| Netflix, Spotify and other protected media | Chromium has no Widevine licence | Use a normal browser |
| Some sites show CAPTCHAs or refuse sign-in | They distrust data-centre addresses | Run the engine at home |
| Camera, microphone, location, extensions | The engine is a remote computer | Not supported |
| `Ctrl+T` and `Ctrl+W` | Your real browser keeps them | `Alt+T` and `Alt+W` |
| One person on two devices at once | Each person has one screen | The newest device takes over |
| Pop-up date and colour pickers, sites with a password pop-up (HTTP login) | Chromium draws them outside the page | Type the date; HTTP login is not supported |

## Shortcuts

`Ctrl+L` address bar · `Alt+T` new tab · `Alt+W` close tab · `Alt+←/→` back and forward · `F5` reload · `Ctrl+D` bookmark · `Ctrl+H` history · `Ctrl+F` find · `Ctrl +/−/0` zoom · `Shift`+right-click sends the right-click to the website

On a Mac, use `Cmd` instead of `Ctrl`.

## Problems

- **Video stutters:** lower **Picture quality** in Settings, make the window smaller, or use a machine with 4 cores.
- **No sound:** click the page once, because browsers block sound until you do. Then check the speaker button.
- **“Sandbox” error:** Chromium protects the engine from harmful pages with a sandbox, and some hosts do not allow it. A host that permits `SYS_ADMIN` (as in `docker-compose.yml`) fixes it. `CHROMIUM_NO_SANDBOX=1` also works but removes that protection, so only visit sites you trust.
- **Codespaces log:** `cat backend/data/engine.log`

## Tests

```bash
cd backend
npm test
```

The tests use a small local website and cover links, typing, dropdowns, pop-ups, sound, downloads, uploads, private tabs, clearing data, invited friends, private addresses and the VPN's fail-closed behaviour. They need the packages from option C.
