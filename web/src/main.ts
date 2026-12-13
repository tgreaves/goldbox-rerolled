import { installNames } from './data/character'
import { installText } from './data/gametext'
import { unexepack } from './data/exepack'
import './style.css'
import '@fontsource/eb-garamond/latin-400.css'
import '@fontsource/eb-garamond/latin-400-italic.css'
import '@fontsource/eb-garamond/latin-600.css'
import { GameFiles, readPicked } from './store/gamefiles'
import { GAMES, lastGame, setGame, type GameProfile } from './games/profile'
import { showViewer } from './ui/viewer'
import { showTitle } from './ui/title'
import { showParty } from './ui/party'
import { setupOffline } from './pwa/register'
import { installGameFont } from './ui/gamefont'
import { installFrames } from './ui/frames'
import { applyPartyLayout, applyScreen, applyTextSize } from './ui/settings'
import { applyGfxClass } from './render/upscale'
import { startGamepad } from './ui/gamepad'
import { accountStatus, initAccount, onSettingsPulled, startAccount } from './store/account'
import { accountLinkWaiting, mountAccount } from './ui/account'
import { mountVersionTag } from './version'
import { aboutHtml, accountPageHtml, homeHtml, pageFromHash, siteHtml, wireSite, type Page } from './ui/site'
import { checkImport, healthSummary, keepHealth, lastHealth } from './store/health'
import { setSoundDevice, soundDevice, toggleMute } from './audio/sfx'
import { generator } from './rules/dice'
import { parseRecord, toImageData } from './data/image'
import { blit, sizeCanvas } from './render/upscale'

const app = document.querySelector<HTMLDivElement>('#app')!
/**
 * The page's one dice source (spec/B-model/host-contracts.md §6): character creation on the party
 * screen and every engine the page starts draw from it, seeded from the clock.
 */
const dice = generator()

// Ctrl-S turns the sound off and on again on every screen, as the original's key reader does
// (spec/C-port/audio.md §2); it replaces the browser's "save page"
window.addEventListener('keydown', (e) => {
  if (e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey && e.key.toLowerCase() === 's') { e.preventDefault(); toggleMute() }
}, true)

async function start() {
  mountVersionTag()
  applyTextSize()
  applyPartyLayout()
  applyScreen()
  applyGfxClass()
  startGamepad()
  // settings that came with the account (IMP-072): apply what can change without a reload
  onSettingsPulled(() => {
    applyTextSize()
    applyPartyLayout()
    applyScreen()
    let v: string | null = null
    try { v = localStorage.getItem('poolrad.sound') } catch { /* storage unavailable */ }
    setSoundDevice(v === 'tandy' || v === 'off' ? v : v === 'pc' ? 'pc' : soundDevice())
  })
  // the site's pages when asked for by address (#/about …) or when an emailed link waits (IMP-112)
  if (accountLinkWaiting() || pageFromHash(location.hash)) return showSite()
  // the game played last, else the first one with files stored
  for (const g of new Set([lastGame(), ...GAMES].filter((x): x is GameProfile => !!x))) {
    if (await GameFiles.stored(g)) return open(await GameFiles.load(g))
  }
  showSite()
}

/** The site's pages follow the address while one is on screen (a game takes the whole page). */
addEventListener('hashchange', () => {
  const r = pageFromHash(location.hash)
  if (r && app.querySelector('.site')) void showSite(r.page, r.signup)
})

async function open(files: GameFiles) {
  setGame(files.game)
  void startAccount(files.game) // sync this game's saves and roster when signed in (IMP-072)
  document.title = `GoldBox Rerolled: ${files.game.name}`
  const exe = files.get('START.EXE')
  if (exe) try { installNames(unexepack(exe).image) } catch { /* names show as #n */ }
  installText(exe, files.get('GAME.OVR')) // the game's messages, read by address (spec/D-appendices/strings.md)
  await installGameFont(files)
  installFrames(files)
  // the files' health (IMP-105), kept for the games screen and the party screen; a few ms (two hashes)
  keepHealth(files.game, await checkImport(files).catch(() => null))
  if (files.game.playable) title(files)
  else showViewer(app, files, showImport)
  // the address back to the plain app while a game runs: Back or a bookmark then starts afresh
  if (location.hash) try { history.replaceState(null, '', location.pathname + location.search) } catch { /* kept */ }
}

/** The title sequence, then the party screen. */
function title(files: GameFiles) {
  showTitle(app, files, () => party(files))
}

function party(files: GameFiles) {
  // the game's demo (games/startup.ts), offered on the party screen instead of the original's start-up
  // menu (IMP-074); it comes back to the party screen
  const demo = files.game.startMenu?.demo
  showParty(app, files, dice, {
    title: () => title(files),
    assets: () => showViewer(app, files, showImport, () => party(files)),
    games: showImport,
    play: (start) => import('./ui/explore').then((m) => m.showExplore(app, files, start, () => party(files), dice)),
    demo: demo ? () => import('./ui/explore').then((m) => m.showExplore(app, files, { kind: 'demo', demo }, () => party(files), dice)) : undefined,
  })
}

const esc = (s: string) => s.replace(/[&<>"]/g, (ch) => `&#${ch.charCodeAt(0)};`)

const escapeHtml = (s: string) => s.replace(/[&<>"]/g, (ch) => `&#${ch.charCodeAt(0)};`)

/** A stored game's health on its card (IMP-105): nothing when all is well or not yet checked */
function healthHtml(g: GameProfile, stored: boolean): string {
  const p = stored ? lastHealth(g) : null
  if (!p || !p.length) return ''
  return `<details class="health${p.some((x) => x.level === 'error') ? ' bad' : ''}"><summary>⚠ ${escapeHtml(healthSummary(p))} with these files</summary>
    <ul class="health-list">${p.map((x) => `<li class="${x.level}">${escapeHtml(x.text)}</li>`).join('')}</ul>
    <p>Re-import the ${escapeHtml(g.folder)} folder from your copy of the game to put it right.</p></details>`
}

/** Back from a game (its Games button, the asset viewer): the site's Play page. */
const showImport = () => showSite('play')

/**
 * The site (IMP-112): the bar and a page. Without one named, the address's page; else Account when an
 * emailed link waits, Play when a game is imported, Home on a first visit.
 */
async function showSite(page?: Page, signup = false) {
  const stored = new Map<string, boolean>()
  for (const g of GAMES) stored.set(g.id, await GameFiles.stored(g).catch(() => false))
  const any = [...stored.values()].some(Boolean)
  if (!page) {
    const r = pageFromHash(location.hash)
    page = accountLinkWaiting() ? 'account' : r?.page ?? (any ? 'play' : 'home')
    signup = r?.signup ?? false
  }
  const want = `#/${page}${signup ? '/signup' : ''}`
  if (location.hash !== want) try { history.replaceState(null, '', want) } catch { /* the address keeps the old page */ }
  document.title = page === 'home' ? 'GoldBox Rerolled' : `GoldBox Rerolled: ${{ play: 'Play', about: 'About', account: 'Account' }[page]}`
  const body = page === 'home' ? homeHtml() : page === 'about' ? aboutHtml() : page === 'account' ? accountPageHtml() : playHtml(stored, any)
  app.innerHTML = siteHtml(page, body)
  window.scrollTo(0, 0)
  const root = app.querySelector<HTMLElement>('.site')!
  wireSite(root)
  void initAccount()
  if (page === 'account') {
    const sec = root.querySelector<HTMLElement>('.account-page')!
    mountAccount(sec, false, signup && !accountStatus().user ? 'signup' : 'view')
    // without a server the section stays empty: say so rather than show a blank page
    const none = root.querySelector<HTMLElement>('.account-none')!
    const check = () => { none.hidden = accountStatus().available !== false }
    check(); setTimeout(check, 1500)
  }
  if (page === 'play') wirePlay(stored)
}

/** The Play page: every game the port knows, with Play, Import and Remove; also the first-run import. */
function playHtml(stored: Map<string, boolean>, any: boolean): string {
  return `
      <h2 class="rubric">Your games</h2>
      <p class="lede">Each game plays from the files of your own copy of the MS-DOS game, for example its folder from the GOG
      release (the data files and <code>START.EXE</code>, which holds the sound effects and the rules tables). They stay on
      this device: nothing is uploaded, and after importing once the game works offline.</p>
      <ul class="games">${GAMES.map((g) => `<li class="${stored.get(g.id) ? 'stored' : ''}">
        ${stored.get(g.id) ? `<canvas class="cover" data-cover="${g.id}" width="320" height="200" role="img" aria-label="${esc(g.name)}: the title screen"></canvas>`
          : `<div class="cover blank" aria-hidden="true"><span>◆</span></div>`}
        <div class="ginfo">${healthHtml(g, !!stored.get(g.id))}<div><strong>${esc(g.name)}</strong> <span class="muted">${stored.get(g.id) ? 'imported' : `not imported: choose its <code>${g.folder}</code> folder`}${g.note ? ` · ${esc(g.note)}` : ''}${g.playable ? '' : ' · assets only'}</span></div>
        <div class="actions">
          ${stored.get(g.id) ? `<button class="primary" data-play="${g.id}">${g.playable ? 'Play' : 'View'}</button>` : ''}
          <button data-import="${g.id}">${stored.get(g.id) ? 'Re-import' : 'Import'}</button>
          ${stored.get(g.id) ? `<button class="muted" data-remove="${g.id}" title="Forget this game's files (characters and saves are kept)">Remove</button>` : ''}
        </div></div></li>`).join('')}</ul>
      <div class="actions"><button class="${any ? '' : 'primary'}" id="folder">Choose a game folder</button> <button id="files" title="For browsers without a folder picker">Choose files</button></div>
      <p class="muted" id="status"></p>
      <input type="file" id="dirInput" webkitdirectory multiple hidden />
      <input type="file" id="fileInput" multiple hidden />`
}

function wirePlay(stored: Map<string, boolean>) {
  // a game stored before the health check (IMP-105), or in another tab: check it once, then draw again
  const unchecked = GAMES.filter((g) => stored.get(g.id) && lastHealth(g) === null)
  if (unchecked.length) void Promise.all(unchecked.map(async (g) => keepHealth(g, await checkImport(await GameFiles.load(g)).catch(() => [])))).then(() => { if (app.querySelector('.page-play')) void showSite('play') })
  const status = app.querySelector<HTMLParagraphElement>('#status')!
  // each imported game's cover: its title screen with the game's name (profile title.cover), from TITLE.DAX alone
  for (const c of app.querySelectorAll<HTMLCanvasElement>('canvas[data-cover]')) {
    const g = GAMES.find((x) => x.id === c.dataset.cover)!
    void GameFiles.loadSome(g, ['TITLE.DAX']).then((files) => {
      const pics = files ? g.title.cover.map((p) => {
        const d = files.record('TITLE', p.record)
        try { return d ? { pic: parseRecord(d).frames[0].picture, x: p.x, y: p.y } : null } catch { return null }
      }) : []
      if (!pics.length || pics.some((p) => !p)) { c.replaceWith(Object.assign(document.createElement('div'), { className: 'cover blank', innerHTML: '<span>◆</span>' })); return }
      const g2 = sizeCanvas(c, 320, 200)
      for (const p of pics) blit(g2, toImageData(p!.pic), p!.x, p!.y)
      c.classList.add('drawn')
    }).catch(() => { /* the blank cover stays */ })
  }
  const dirInput = app.querySelector<HTMLInputElement>('#dirInput')!
  const fileInput = app.querySelector<HTMLInputElement>('#fileInput')!
  let expected: GameProfile | null = null

  async function take(list: Iterable<File>) {
    status.textContent = 'Reading files…'
    const { game, files: picked } = await readPicked(list)
    if (!game) {
      status.textContent = `These are not the files of a game the port knows (${GAMES.map((g) => g.name).join(', ')}).`
      return
    }
    if (expected && game !== expected) status.textContent = `These are ${game.name} files, not ${expected.name}: importing them as ${game.name}.`
    const files = new GameFiles(picked, game)
    if (!files.complete()) {
      status.textContent = `Found ${picked.size} ${game.name} files, but not the full set (the .DAX files are needed).`
      return
    }
    // the files' health (IMP-105): an error stops the import, a warning is said before the game opens
    const problems = await checkImport(files)
    if (problems.some((p) => p.level === 'error')) {
      status.innerHTML = `These ${escapeHtml(game.name)} files cannot be used as they are:<ul class="health-list">${problems.map((p) => `<li class="${p.level}">${escapeHtml(p.text)}</li>`).join('')}</ul>Copy the ${escapeHtml(game.folder)} folder again from your copy of the game, then import it again.`
      return
    }
    status.textContent = `Saving ${picked.size} ${game.name} files for offline use…`
    await GameFiles.save(game, picked)
    keepHealth(game, problems)
    if (problems.length) {
      status.innerHTML = `Imported, with ${healthSummary(problems)}:<ul class="health-list">${problems.map((p) => `<li class="${p.level}">${escapeHtml(p.text)}</li>`).join('')}</ul>`
      await new Promise((r) => setTimeout(r, 4000))
    }
    await open(files)
  }
  const pick = () => { dirInput.value = ''; dirInput.click() }
  fileInput.addEventListener('click', () => { fileInput.value = '' })

  app.querySelectorAll<HTMLButtonElement>('[data-play]').forEach((b) => b.addEventListener('click', async () => {
    const g = GAMES.find((x) => x.id === b.dataset.play)!
    status.textContent = `Loading ${g.name}…`
    await open(await GameFiles.load(g))
  }))
  app.querySelectorAll<HTMLButtonElement>('[data-import]').forEach((b) => b.addEventListener('click', () => {
    expected = GAMES.find((x) => x.id === b.dataset.import) ?? null
    status.textContent = expected ? `Choose the ${expected.folder} folder of ${expected.name}.` : ''
    pick()
  }))
  app.querySelectorAll<HTMLButtonElement>('[data-remove]').forEach((b) => b.addEventListener('click', async () => {
    const g = GAMES.find((x) => x.id === b.dataset.remove)!
    if (!confirm(`Remove ${g.name}'s game files from this browser? Its characters and saved games are kept, and come back when you import it again.`)) return
    await GameFiles.remove(g)
    keepHealth(g, null)
    void showSite('play')
  }))
  app.querySelector('#folder')?.addEventListener('click', pick)
  app.querySelector('#files')?.addEventListener('click', () => fileInput.click())
  dirInput.addEventListener('change', () => dirInput.files && take(dirInput.files))
  fileInput.addEventListener('change', () => fileInput.files && take(fileInput.files))
}

setupOffline()
start()
