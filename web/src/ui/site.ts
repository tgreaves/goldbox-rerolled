// The site around the games (IMP-112; spec/C-port/app-flow.md §2.2): a bar along the top (Home, Play,
// About, the account, GitHub) over pages on the games' parchment (IMP-093): Home says what the project
// is and what it adds, Play holds the games and their import (main.ts), Account the account section,
// About the project, credits and the legal notice. Pages are addressed by the fragment (#/play,
// #/about, #/account, #/account/signup); the emailed links' #confirm= and #reset= are the account's.
import { accountStatus, onAccountStatus, type AccountStatus } from '../store/account'
import { REPO, versionHtml } from '../version'

export type Page = 'home' | 'play' | 'about' | 'account'
export const PAGES: Page[] = ['home', 'play', 'about', 'account']

/** The page a fragment names, with its account mode; null when it names none. */
export function pageFromHash(hash: string): { page: Page; signup: boolean } | null {
  const m = /^#\/(home|play|about|account)?(\/signup)?$/.exec(hash)
  if (!m) return hash === '#/' ? { page: 'home', signup: false } : null
  return { page: (m[1] as Page | undefined) ?? 'home', signup: !!m[2] }
}

const GITHUB_ICON = `<svg viewBox="0 0 16 16" width="18" height="18" aria-hidden="true"><path fill="currentColor" d="M8 0a8 8 0 0 0-2.53 15.59c.4.07.55-.17.55-.38v-1.33c-2.23.48-2.7-1.07-2.7-1.07-.36-.92-.89-1.17-.89-1.17-.73-.5.06-.49.06-.49.8.06 1.23.83 1.23.83.71 1.22 1.87.87 2.33.66.07-.52.28-.87.5-1.07-1.78-.2-3.65-.89-3.65-3.95 0-.87.31-1.59.83-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82a7.6 7.6 0 0 1 4 0c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.28.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48v2.2c0 .21.15.46.55.38A8 8 0 0 0 8 0Z"/></svg>`

const label = (s: AccountStatus) => (s.user ? s.user : 'Sign in')

/** The bar, the page's own content, the footer. */
export function siteHtml(page: Page, body: string): string {
  const s = accountStatus()
  const link = (p: Page, text: string, extra = '') => `<a href="#/${p}"${p === page ? ' aria-current="page"' : ''}${extra}>${text}</a>`
  return `<div class="site entry parchment">
    <nav class="site-nav" aria-label="Site">
      <a class="brand" href="#/home">GoldBox <span>Rerolled</span></a>
      <span class="links">${link('home', 'Home')}${link('play', 'Play')}${link('about', 'About')}${link('account', escape(label(s)), ` class="acct-link"${s.available === true ? '' : ' hidden'}`)}<a class="gh" href="${REPO}" target="_blank" rel="noopener" title="GoldBox Rerolled on GitHub" aria-label="GitHub">${GITHUB_ICON}</a></span>
    </nav>
    <main class="site-page box page-${page}">${body}</main>
    <footer class="site-foot">${versionHtml()}<br>An independent fan project, not affiliated with or endorsed by SSI or Wizards of the Coast. <a href="#/about">Credits and legal</a></footer>
  </div>`
}

/** Keep the bar's account link (and Home's call to make one) in step with the account. */
export function wireSite(root: HTMLElement) {
  const show = (s: AccountStatus) => {
    const a = root.querySelector<HTMLAnchorElement>('.acct-link')
    if (a) { a.hidden = s.available !== true; a.textContent = label(s) }
    root.querySelectorAll<HTMLElement>('[data-needs-server]').forEach((el) => { el.hidden = s.available !== true || (el.dataset.needsServer === 'signed-out' && !!s.user) })
  }
  show(accountStatus())
  const stop = onAccountStatus((s) => { if (!root.isConnected) { stop(); return } show(s) })
}

const escape = (s: string) => s.replace(/[&<>"]/g, (ch) => `&#${ch.charCodeAt(0)};`)

const FEATURES: [string, string][] = [
  ['A 3D view', 'Smooth modern 3D, or the original drawn view, pixel for pixel. Switch in Settings.'],
  ['Maps', 'The area map stays on screen; tap a square and the party walks there. Drag the wilderness to look around.'],
  ['Combat', 'Tap an enemy to attack. Reach, danger and attacks from behind are shown, with health bars and damage over heads. One button puts the whole party on Quick.'],
  ['Magic', 'Cast from the character sheet. Keep sets of spells and memorise a whole set again in one go.'],
  ['Towns and camp', 'Shops, temples, training halls and camp each in one window, money and appraisal handled in place.'],
  ['Saving', 'Save anywhere, with an autosave and lists that show where and when. Saves keep the original format, so they load in DOSBox too.'],
  ['Help at hand', 'The journal and commissions on the command bar, a rules reference, and the numbers on the sheet explained.'],
  ['Any device', 'Keyboard, mouse, touch or game controller. It installs as an app and plays offline, with a CRT look for the nostalgic.'],
  ['Accounts', 'Optional: your characters and saved games follow you to every browser you sign in on.'],
]

export function homeHtml(): string {
  return `
    <header class="hero">
      <div class="plaque"><h1>GoldBox <span>Rerolled</span></h1></div>
      <p class="tagline">SSI's Gold Box role-playing games, in your browser</p>
      <p class="cta"><a class="button primary" href="#/play">Play now »</a><a class="button" href="#/account/signup" data-needs-server="signed-out" hidden>Create an account</a></p>
      <p class="muted small">Bring your own copy of the game. Nothing to install, and your game files never leave your device.</p>
    </header>
    <section>
      <p>GoldBox Rerolled is a new engine for the Gold Box games, the <em>Advanced Dungeons &amp; Dragons</em> role-playing
      games Strategic Simulations, Inc. released from 1988, starting with <em>Pool of Radiance</em>. It was rebuilt by studying
      the original programs, so the rules, the scripts and even the quirks are SSI's own. It reads the files of your copy of the
      MS-DOS game, such as the GOG release, and plays them in a modern browser on a computer, tablet or phone.</p>
      <p>Around the original game it adds what a modern one would have: maps you can travel with a tap, clearer combat,
      shops and camp in one window each, and saved games that follow you from device to device.</p>
    </section>
    <section>
      <h2 class="rubric">The games</h2>
      <ul class="site-games">
        <li><strong>Pool of Radiance</strong> <span class="muted">1988</span><span>Playable from start to finish.</span></li>
        <li><strong>Curse of the Azure Bonds</strong> <span class="muted">1989</span><span>Playable at an early stage: being built, expect gaps.</span></li>
        <li><strong>Secret of the Silver Blades</strong> <span class="muted">1990</span><span>Playable at an early stage: being built, expect gaps.</span></li>
      </ul>
    </section>
    <section>
      <h2 class="rubric">How to start</h2>
      <ol class="steps">
        <li>Get the MS-DOS version of the game, for example from GOG, and find its folder: <code>POOLRAD</code>, <code>CURSE</code> or <code>BLADES</code>.</li>
        <li>Go to <a href="#/play">Play</a> and choose that folder. The files are kept in this browser so the game works offline; nothing is uploaded.</li>
        <li>If you like, <a href="#/account/signup">create an account</a>, and your characters and saved games come with you to any browser you sign in on.</li>
      </ol>
    </section>
    <section>
      <h2 class="rubric">What it adds</h2>
      <ul class="features">${FEATURES.map(([t, d]) => `<li><strong>${t}</strong><span>${d}</span></li>`).join('')}</ul>
      <p>The rest is the original game. The rules are left as SSI wrote them, quirks included, and every deliberate
      change is listed in the project's <a href="${REPO}/blob/main/IMPROVEMENTS.md" target="_blank" rel="noopener">register of improvements</a>.</p>
    </section>
    <section class="site-box" data-needs-server="signed-out" hidden>
      <h2 class="rubric">Create an account</h2>
      <p>Free. Keep your characters and saved games on the server and carry on where you left off on any device. Without one, everything stays in this browser.</p>
      <p><a class="button primary" href="#/account/signup">Create an account »</a></p>
    </section>`
}

export function aboutHtml(): string {
  return `
    <h2 class="rubric">About the project</h2>
    <p>GoldBox Rerolled reimplements the engine SSI used for its Gold Box games, so that they can be played on today's devices
    without an emulator. The work began with <em>Pool of Radiance</em>: its program was taken apart and written down as a
    specification detailed enough to rebuild the game from, and the browser engine was built from that. <em>Curse of the
    Azure Bonds</em> and <em>Secret of the Silver Blades</em> followed on the same engine, each game described by its own data.</p>
    <p>The engine is checked against the originals running in DOSBox: the same walks, purchases and rests give the same screens
    and the same saved games. Where it departs from the original, on purpose, the change is written down.</p>
    <p>It is open source: the engine, the specification and the tools are on <a href="${REPO}" target="_blank" rel="noopener">GitHub</a>,
    which is also the place for bug reports.</p>
    <h2 class="rubric">Your game files</h2>
    <p>No game data comes with GoldBox Rerolled: you play with the files of your own copy of each game. They are read in your
    browser and kept there, never uploaded, so after the first import the game works offline. An account, if you make one,
    keeps only your characters, saved games and settings.</p>
    <h2 class="rubric">Credits and legal</h2>
    <p>The Gold Box games were made by Strategic Simulations, Inc. under licence from TSR; <em>Pool of Radiance</em>'s engine was
    led by Chuck Kroegel and the game designed with George MacDonald. <em>Advanced Dungeons &amp; Dragons</em> and
    <em>Forgotten Realms</em> belong to Wizards of the Coast. GoldBox Rerolled is an independent fan project, not affiliated
    with or endorsed by any of them, and all trademarks belong to their owners.</p>
    <p>The journal entries, proclamations and tavern tales of <em>Pool of Radiance</em> come from the
    <a href="https://poolofradiance.fandom.com/wiki/Journal_Entries" target="_blank" rel="noopener">Pool of Radiance Wiki</a>, and
    those of <em>Curse of the Azure Bonds</em> from the <a href="https://goldbox.fandom.com/wiki/Curse_of_the_Azure_Bonds/Journal" target="_blank" rel="noopener">Gold Box Wiki</a>,
    both on Fandom under <a href="https://creativecommons.org/licenses/by-sa/3.0/" target="_blank" rel="noopener">CC BY-SA 3.0</a>.
    <em>Secret of the Silver Blades</em>' journal was transcribed from the printed Adventurer's Journal; it is shown only to
    players who import that game.</p>
    <p class="muted">What an account keeps, and how its email address is used, is under Privacy on the <a href="#/account">account page</a>.</p>`
}

export function accountPageHtml(): string {
  return `<section class="account-sec account-page" aria-label="Account"></section>
    <p class="muted small account-none" hidden>Accounts need the GoldBox Rerolled server, which this copy of the app is not running on. Everything is kept in this browser.</p>`
}
