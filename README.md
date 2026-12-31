# Pinochle Card Room

Four-handed partnership pinochle with live video chat, as a static web page.
Play with friends peer-to-peer (there is no game server), or on your own
against three computer players. Empty seats at a table are filled by the
computer, so any number of people from one to four can play.

## Playing

**With friends**

1. One person enters a name and clicks **Create Table**, then shares the
   five-letter room code or the invite link.
2. Everyone else opens the link (or enters the code) and clicks **Join**.
   The first guest sits across from the host as their partner; the host can
   swap seats or remove a player before dealing.
3. The host picks the house rules and clicks **Deal the Cards**.
4. Allow the camera and microphone if you want video — the game works
   without them.

**On your own** — click **Play vs Computer**.

### At the table

- Cards you may legally play are lit; the rest are shaded and sit a little
  lower. A line above your hand always says what is expected of you and why
  ("you're out of ♥: trump it, and over-trump").
- Once trump is named, every trump card in your hand is tinted gold. While
  you are choosing trump your whole hand stays in view, and pointing at a
  suit lifts those cards out of it.
- Cards passed to you stand up out of your hand for a few seconds and stay
  marked **NEW** until the first trick.
- Before the first trick the **meld is laid out on the table**: the bid
  winner's cards first, then round the table, each player's scoring cards
  with every score on its own line. Play begins when everyone has pressed
  **Ready to Play** (or after a minute).
- The top bar shows the score, the contract, and whether the bidders are
  still on track to make it.
- **Last trick** replays the previous trick. The **☰ menu** has the score
  sheet, the rules in force, a log of the hand, sound, a four-colour deck,
  and "tap twice to play" for touch screens.
- After each hand you can review all four hands as dealt.
- Keyboard: arrow keys move through your hand, **Enter** plays, **H** jumps
  to your hand, **L** shows the last trick, **M** opens the menu, **Esc**
  closes things.

### When someone drops

- A guest who refreshes or loses signal is put back in their seat
  automatically when they return. The computer gives them about
  fifteen seconds, then plays their cards so the hand keeps moving.
- A seat belongs to the browser tab that took it. Anyone else who turns up
  with the room code once a game is under way — a latecomer, or a player
  coming back on a different phone — waits while the host is asked whether
  to seat them, and in whose place (an absent player or a computer). Until
  the host says yes they see nothing of the game.
- If the **host** refreshes or their browser restarts, the page offers
  **Resume game**: the table reopens under the same room code and the
  guests reconnect on their own. A saved game is kept for six hours.
- If the host chooses **Leave table** the table closes for everyone, and
  the guests are told so rather than left waiting.
- When a game ends the host can start another with **Play Again**.

## Rules

Defaults shown; ⚙ marks what the host can change under **House Rules**.

| Rule | Default |
|---|---|
| Deck | 48 cards — two each of A 10 K Q J 9 in every suit |
| Goal ⚙ | First team to 150 points (100 / 150 / 200 / 300) |
| Bidding ⚙ | Opens at 25 (20 / 25 / 30), raise by at least 1, a pass is final |
| Stick the dealer ⚙ | If the other three pass, the dealer must bid the minimum — or off: four passes throw the hand in |
| Trump | The bid winner names trump and leads the first trick |
| Passing ⚙ | Bidder's partner passes 3 cards to the bidder, who returns 3 (or 4, or no passing) |
| Peek ⚙ | Peek: the bidder sees the passed cards before returning · No peek: the bidder chooses what to return first |
| Play rules ⚙ | Must head: follow suit and beat the winning card if able, trump when void, over-trump if able · or must trump only · or follow suit only |
| Ties | Of two identical cards, the first one played wins |
| Counters ⚙ | Each ace, ten and king taken in tricks = 1 point; last trick +1 (or +2) |
| Making the bid | The bid team scores meld + tricks if together they reach the bid; otherwise they lose the bid |
| No tricks ⚙ | A team that wins no tricks scores nothing that hand — or let meld count anyway |
| Bidder goes out | If both teams cross the goal in the same hand, the bid team wins |
| Pace ⚙ | How long the computer players and the table animations take (relaxed / normal / fast) |

### Meld

| Meld | Points | Double |
|---|---|---|
| Run in trump (A 10 K Q J) | 15 | 150 |
| Royal marriage (K+Q of trump) | 4 | 8 |
| Marriage (K+Q off suit) | 2 | each |
| Pinochle (J♦ + Q♠) | 4 | 30 |
| Aces around | 10 | 100 |
| Kings around | 8 | 80 |
| Queens around | 6 | 60 |
| Jacks around | 4 | 40 |
| Dix (9 of trump) | 1 | each |

## How it works

- **No server.** The host's browser shuffles, deals and referees. Every
  other browser is sent only what that seat is allowed to see — its own
  cards, never anyone else's — and every action a guest sends is checked
  against the rules before it counts. The one thing this cannot guard
  against is the host themselves: someone hosting could inspect their own
  browser's memory. Play with people you'd play cards with.
- **Connections** are made with [PeerJS](https://peerjs.com) (bundled in
  `js/vendor/`) through the free public PeerJS broker, which only
  introduces the browsers to each other. Game data and video then travel
  directly between players.
- **Video** is a small mesh: each player sends one low-resolution stream
  (about 300 kbps) to each other player. Without a camera you join with
  audio only, or with neither. A free public TURN relay (Open Relay) is
  used when two players cannot reach each other directly.
- **Computer players** remember what has been played, work out who is out
  of which suit, choose bids and trump by playing out sample hands, and
  choose passes by weighing sets of cards against sample partner hands.

### Hosting your own copy

The site is plain files — no build step.

1. Fork or clone the repository.
2. **Settings → Pages → Deploy from a branch → `main` → `/ (root)`**.
3. It is live at `https://YOUR-USERNAME.github.io/pinochle/`.

To use your own PeerJS server or TURN relay (recommended if you play
often — the public ones are shared and come with no guarantee), add a file
`js/config.js` and load it first in `index.html`
(`<script src="js/config.js"></script>` above the other scripts):

```js
window.PINOCHLE_PEER = {
  host: 'peer.example.com', port: 443, path: '/', secure: true,
  config: { iceServers: [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'turn:turn.example.com:3478', username: 'user', credential: 'secret' },
  ] },
};
```

The page only talks to the servers its Content-Security-Policy names, so a
PeerJS server of your own must also be added to `connect-src` in the
`<meta http-equiv="Content-Security-Policy">` tag at the top of `index.html`
— both forms, e.g. `https://peer.example.com wss://peer.example.com`.
Without that the browser blocks the connection and nobody can join. (A TURN
relay needs no entry.)

## Development

```sh
npm install                      # dev tools only: ESLint, Playwright, a local PeerServer
npx playwright install chromium  # once, for the browser tests
npm start                        # serve the app at http://localhost:8080
npm test                         # everything below, in order
```

| Command | What it checks |
|---|---|
| `npm run lint` | The scripts share one global scope; this catches undefined and doubly-declared names across files |
| `npm run test:sim` | Rules, meld and scoring against hand-built cases and an independent scorekeeper, then hundreds of full computer-played games under every rule set (`node tests/sim.test.mjs 2000` for more) |
| `npm run test:e2e` | A practice game in a real browser: mouse, keyboard only, touch on a phone, one non-default set of house rules played to game over, the trump picker, new cards and the meld laid out on the table, resume after reload, small screens |
| `npm run test:multi` | A four-seat table in one browser over a stand-in network: lobby, a full hand with a check that no seat is ever sent another's cards, forged and malformed messages, strangers and latecomers, refreshes, the same seat in two tabs, silent drops, host resume, play again |
| `npm run test:real` | The real PeerJS and WebRTC stack against a local PeerServer with a fake camera: video mesh, bitrate caps, reconnects |
| `node tests/arena.mjs --b old-bots.js` | Plays the current computer players against another version on mirrored deals, to measure whether a change made them stronger |

The same checks run on every push (`.github/workflows/ci.yml`).

### Layout

```
index.html          markup and Content-Security-Policy (no inline scripts)
css/style.css       all styling
js/cards.js         deck and card helpers
js/meld.js          meld scoring
js/rules.js         the rules engine: pure functions over a game state
js/bots.js          computer players
js/network.js       PeerJS connections, heartbeats, video calls
js/anim.js          table layout and card animation
js/prefs.js         sound and player preferences
js/game.js          host-side game flow and message handling
js/ui.js            rendering one seat's view of the table
js/main.js          lobby, joining, rejoining and resuming
```
