import { ItemView, Menu, Scope, setIcon, setTooltip, ViewStateResult, WorkspaceLeaf } from 'obsidian';
import { BookmarksModal } from './bookmarks';
import { BLANK, BrowserTab, setFavicon, TabOptions } from './BrowserTab';
import { clipPage } from './clip';
import { FindResult, getRemote } from './electron';
import type WebBrowserPlugin from './main';
import type { WebsiteTheme } from './main';
import { googleSignInBlocked, toUrl } from './url';

export const VIEW_TYPE_BROWSER = 'web-browser-view';

interface SavedTab extends TabOptions {
	url: string;
}

const THEMES: WebsiteTheme[] = ['auto', 'light', 'dark'];

interface SavedTabs {
	tabs: SavedTab[];
	active: number;
}

function parseState(state: unknown): SavedTabs | null {
	const s = state as { tabs?: unknown; active?: unknown; url?: unknown } | null;
	if (Array.isArray(s?.tabs)) {
		const saved = s.tabs as Partial<SavedTab>[];
		const activeTab = saved[typeof s.active === 'number' ? s.active : 0];
		const valid = saved.filter((t) => typeof t?.url === 'string');
		// Pinned tabs come first; keep the original object order so the active tab can be found again.
		const order = [...valid].sort((a, b) => Number(b.pinned === true) - Number(a.pinned === true));
		const tabs = order.map((t) => ({
			url: t.url!,
			title: typeof t.title === 'string' ? t.title : '',
			zoom: typeof t.zoom === 'number' && t.zoom > 0 ? t.zoom : 1,
			theme: THEMES.includes(t.theme as WebsiteTheme) ? t.theme : null,
			pinned: t.pinned === true,
		}));
		if (tabs.length) return { tabs, active: Math.max(order.indexOf(activeTab!), 0) };
	}
	// State saved by earlier versions: a single URL.
	if (typeof s?.url === 'string') return { tabs: [{ url: s.url, title: '' }], active: 0 };
	return null;
}

export class BrowserView extends ItemView {
	private tabs: BrowserTab[] = [];
	private active: BrowserTab | null = null;
	/** State that arrived before onOpen built the panel. */
	private pending: SavedTabs | null = null;
	private tabsEl: HTMLElement | null = null;
	private pagesEl!: HTMLElement;
	private addressEl!: HTMLInputElement;
	private backEl!: HTMLButtonElement;
	private forwardEl!: HTMLButtonElement;
	private reloadEl!: HTMLButtonElement;
	private starEl!: HTMLButtonElement;
	private noticeEl!: HTMLElement;
	private noticeTarget = '';
	private findEl!: HTMLElement;
	private findInput!: HTMLInputElement;
	private findCountEl!: HTMLElement;
	private errorEl!: HTMLElement;
	private errorTitleEl!: HTMLElement;
	private errorDetailEl!: HTMLElement;
	/** Tab being dragged to a new position in the tab bar. */
	private dragged: BrowserTab | null = null;
	/** What the Obsidian tab header shows, to skip redundant (flickering) updates. */
	private header = { title: '', favicon: '' };

	constructor(
		leaf: WorkspaceLeaf,
		readonly plugin: WebBrowserPlugin,
	) {
		super(leaf);
		// Not a navigation view: opening a note must not replace the browser.
		this.navigation = false;
		// Shortcuts while focus is on the tab bar or toolbar. Inside a page, BrowserTab catches them.
		this.scope = new Scope(this.app.scope);
		this.scope.register(['Mod'], 't', () => {
			this.newTab();
			return false;
		});
		this.scope.register(['Mod'], 'w', () => {
			if (this.active) this.closeTab(this.active);
			return false;
		});
		this.scope.register(['Mod'], 'f', () => {
			this.openFind();
			return false;
		});
	}

	get partition() {
		return this.plugin.partition;
	}

	getViewType() {
		return VIEW_TYPE_BROWSER;
	}

	getDisplayText() {
		return this.active?.title || 'New tab';
	}

	getIcon() {
		return 'globe';
	}

	getState() {
		return {
			...super.getState(),
			tabs: this.tabs.map(
				(t): SavedTab => ({ url: t.url, title: t.title, zoom: t.zoom, theme: t.theme, pinned: t.pinned }),
			),
			active: this.active ? this.tabs.indexOf(this.active) : 0,
		};
	}

	async setState(state: unknown, result: ViewStateResult) {
		const saved = parseState(state);
		if (saved) {
			if (this.tabsEl) this.restore(saved);
			else this.pending = saved;
		}
		await super.setState(state, result);
	}

	focusAddress() {
		this.addressEl.focus();
	}

	async onOpen() {
		const root = this.contentEl;
		root.empty();
		root.addClass('web-browser');

		const tabBar = root.createDiv({ cls: 'web-browser-tabbar' });
		this.tabsEl = tabBar.createDiv({ cls: 'web-browser-tabs' });
		this.listenForTabDrags(this.tabsEl);
		// Double-click on the empty part of the tab bar opens a new tab, as in Chrome.
		this.registerDomEvent(this.tabsEl, 'dblclick', (e) => {
			if (e.target === e.currentTarget) this.newTab();
		});
		this.button(tabBar, 'plus', 'New tab', () => this.newTab());

		const bar = root.createDiv({ cls: 'web-browser-toolbar' });
		this.backEl = this.button(bar, 'arrow-left', 'Back', () => this.active?.webview.goBack());
		this.forwardEl = this.button(bar, 'arrow-right', 'Forward', () => this.active?.webview.goForward());
		this.reloadEl = this.button(bar, 'rotate-cw', 'Reload', () => {
			const tab = this.active;
			if (tab?.loading) tab.webview.stop();
			else tab?.retry();
		});
		this.addressEl = bar.createEl('input', {
			type: 'text',
			cls: 'web-browser-address',
			attr: { placeholder: 'Search or enter address', spellcheck: 'false' },
		});
		this.starEl = this.button(bar, 'star', 'Bookmark this page', () => this.toggleBookmark());
		this.starEl.addClass('web-browser-star');
		const menuEl = this.button(bar, 'menu', 'Menu', () => this.openMenu(menuEl));
		this.registerDomEvent(this.addressEl, 'focus', () => this.addressEl.select());
		this.registerDomEvent(this.addressEl, 'input', () => {
			if (this.active) this.active.typed = this.addressEl.value;
		});
		this.registerDomEvent(this.addressEl, 'keydown', (e) => {
			const tab = this.active;
			if (!tab) return;
			if (e.key === 'Enter') {
				const url = toUrl(this.addressEl.value, this.plugin.searchUrl);
				if (url) {
					tab.navigate(url);
					tab.webview.focus();
				}
			} else if (e.key === 'Escape') {
				// Keep Obsidian from also handling Esc (it switched to another tab).
				e.preventDefault();
				e.stopPropagation();
				tab.typed = null;
				// Blur first: showUrl skips the address bar while it has focus.
				this.addressEl.blur();
				this.showUrl();
			}
		});

		// Find in page, for the active tab. Enter: next match, Shift+Enter: previous, Esc: close.
		this.findEl = root.createDiv({ cls: 'web-browser-find' });
		this.findInput = this.findEl.createEl('input', {
			type: 'text',
			cls: 'web-browser-find-input',
			attr: { placeholder: 'Find in page', spellcheck: 'false' },
		});
		this.findCountEl = this.findEl.createSpan({ cls: 'web-browser-find-count' });
		this.button(this.findEl, 'chevron-up', 'Previous match', () => this.find(false));
		this.button(this.findEl, 'chevron-down', 'Next match', () => this.find(true));
		this.button(this.findEl, 'x', 'Close', () => this.closeFind());
		this.registerDomEvent(this.findInput, 'input', () => this.find(true, true));
		this.registerDomEvent(this.findInput, 'keydown', (e) => {
			if (e.key === 'Enter') {
				e.preventDefault();
				this.find(!e.shiftKey);
			} else if (e.key === 'Escape') {
				e.preventDefault();
				e.stopPropagation();
				this.closeFind();
			}
		});

		// Shown while Google refuses sign-in in this embedded browser, with a way out.
		this.noticeEl = root.createDiv({ cls: 'web-browser-notice' });
		this.noticeEl.createSpan({
			text: 'Google blocked sign-in in this embedded browser. Sign in with your default browser instead.',
		});
		const noticeButton = this.noticeEl.createEl('button', { cls: 'mod-cta', text: 'Open in default browser' });
		this.registerDomEvent(noticeButton, 'click', () => void getRemote()?.shell.openExternal(this.noticeTarget));

		this.pagesEl = root.createDiv({ cls: 'web-browser-pages' });
		// Covers the page when it failed to load or crashed, instead of leaving it blank.
		this.errorEl = this.pagesEl.createDiv({ cls: 'web-browser-error' });
		this.errorTitleEl = this.errorEl.createEl('h3');
		this.errorDetailEl = this.errorEl.createEl('p');
		const errorButtons = this.errorEl.createDiv({ cls: 'web-browser-error-buttons' });
		const retry = errorButtons.createEl('button', { cls: 'mod-cta', text: 'Try again' });
		this.registerDomEvent(retry, 'click', () => this.active?.retry());
		const external = errorButtons.createEl('button', { text: 'Open in default browser' });
		this.registerDomEvent(external, 'click', () => {
			const url = this.active?.url;
			if (url && /^https?:/i.test(url)) void getRemote()?.shell.openExternal(url);
		});
		this.restore(this.pending ?? { tabs: [{ url: this.plugin.homeUrl }], active: 0 });
		this.pending = null;
	}

	async onClose() {
		for (const tab of this.tabs) tab.destroy();
		this.tabs = [];
		this.active = null;
		this.tabsEl = null;
		this.contentEl.empty();
	}

	openTab(url: string, activate: boolean, after?: BrowserTab, options: TabOptions = {}) {
		if (!this.tabsEl) return;
		// Pinned tabs stay in front of the others.
		const pinnedCount = this.pinnedCount();
		const wanted = after ? this.tabs.indexOf(after) + 1 : this.tabs.length;
		const index = options.pinned ? Math.min(wanted, pinnedCount) : Math.max(wanted, pinnedCount);
		const tab = new BrowserTab(this, this.tabsEl, this.pagesEl, index, url, options);
		this.tabs.splice(index, 0, tab);
		if (activate) this.activate(tab);
		void this.app.workspace.requestSaveLayout();
		return tab;
	}

	newTab() {
		const tab = this.openTab(this.plugin.homeUrl, true);
		if (tab?.url === BLANK) this.focusAddress();
	}

	applyTheme() {
		for (const tab of this.tabs) tab.applyTheme();
	}

	onSettingsChange() {
		this.applyTheme();
		this.updateHeader(true);
	}

	/** After all stored data was deleted: drop back/forward history and reload every tab. */
	clearHistory() {
		for (const tab of this.tabs) tab.clearHistory();
		this.updateButtons();
	}

	/** Recreates every tab, for example after the partition changed. */
	rebuild() {
		const saved = parseState(this.getState());
		if (saved) this.restore(saved, true);
	}

	closeTab(tab: BrowserTab) {
		const index = this.tabs.indexOf(tab);
		if (index < 0) return;
		// Closing the last tab closes the panel, like closing a browser window.
		if (this.tabs.length === 1) {
			this.leaf.detach();
			return;
		}
		tab.destroy();
		this.tabs.splice(index, 1);
		if (tab === this.active) {
			this.active = null;
			this.activate(this.tabs[Math.min(index, this.tabs.length - 1)]!);
		}
		void this.app.workspace.requestSaveLayout();
	}

	activate(tab: BrowserTab) {
		if (tab === this.active) return;
		if (this.active?.ready) this.active.webview.stopFindInPage('clearSelection');
		this.active?.setActive(false);
		this.active = tab;
		tab.setActive(true);
		this.showUrl(true);
		this.updateButtons();
		this.updateHeader();
		if (this.findEl.hasClass('is-visible')) this.find(true, true);
		void this.app.workspace.requestSaveLayout();
	}

	/** Right-click menu of a tab in the tab bar. */
	openTabMenu(tab: BrowserTab, e: MouseEvent) {
		const menu = new Menu();
		menu.addItem((i) =>
			i
				.setTitle('Duplicate tab')
				.setIcon('copy')
				.onClick(() =>
					this.openTab(tab.url, true, tab, { title: tab.title, zoom: tab.zoom, theme: tab.theme, pinned: tab.pinned }),
				),
		);
		menu.addItem((i) =>
			i
				.setTitle(tab.pinned ? 'Unpin tab' : 'Pin tab')
				.setIcon(tab.pinned ? 'pin-off' : 'pin')
				.onClick(() => this.togglePin(tab)),
		);
		menu.addItem((i) => i.setTitle('Reload').setIcon('rotate-cw').onClick(() => tab.retry()));
		menu.addItem((i) => i.setTitle('Close tab').setIcon('x').onClick(() => this.closeTab(tab)));
		menu.showAtMouseEvent(e);
	}

	openFind() {
		this.findEl.addClass('is-visible');
		this.findInput.focus();
		this.findInput.select();
		if (this.findInput.value) this.find(true, true);
	}

	/** Called by a tab with its find results. */
	onFound(tab: BrowserTab, result: FindResult) {
		if (tab !== this.active || !this.findEl.hasClass('is-visible')) return;
		if (result.matches) this.findCountEl.setText(`${result.activeMatchOrdinal}/${result.matches}`);
		else if (result.finalUpdate) this.findCountEl.setText('No matches');
	}

	async clipPage() {
		const tab = this.active;
		if (tab && tab.url !== BLANK) await clipPage(this.plugin, tab);
	}

	/** `restart` starts a new search (the text changed); otherwise moves to the next or previous match. */
	private find(forward: boolean, restart = false) {
		const tab = this.active;
		if (!tab?.ready) return;
		const text = this.findInput.value;
		if (!text) {
			tab.webview.stopFindInPage('clearSelection');
			this.findCountEl.setText('');
			return;
		}
		tab.webview.findInPage(text, { forward, findNext: restart });
	}

	private closeFind() {
		if (this.active?.ready) this.active.webview.stopFindInPage('clearSelection');
		this.findEl.removeClass('is-visible');
		this.findCountEl.setText('');
		this.active?.webview.focus();
	}

	/** Called by a tab when its URL, title, favicon or loading state changes. */
	onTabChange(tab: BrowserTab, save: boolean) {
		if (save) void this.app.workspace.requestSaveLayout();
		if (tab !== this.active) return;
		this.showUrl();
		this.updateButtons();
		this.updateHeader();
	}

	/** Drag a tab onto another one to move it before or after it (by which half the pointer is over). */
	private listenForTabDrags(tabsEl: HTMLElement) {
		const target = (e: DragEvent) => {
			const el = (e.target as HTMLElement).closest('.web-browser-tab');
			const tab = this.tabs.find((t) => t.el === el);
			// A tab only moves among the tabs with the same pinned state.
			if (!tab || !this.dragged || tab === this.dragged || tab.pinned !== this.dragged.pinned) return null;
			const rect = tab.el.getBoundingClientRect();
			return { tab, after: e.clientX > rect.left + rect.width / 2 };
		};
		const clearMarks = () => {
			for (const t of this.tabs) t.el.removeClass('drop-before', 'drop-after');
		};
		this.registerDomEvent(tabsEl, 'dragstart', (e) => {
			this.dragged = this.tabs.find((t) => t.el === e.target) ?? null;
			if (e.dataTransfer) e.dataTransfer.effectAllowed = 'move';
		});
		this.registerDomEvent(tabsEl, 'dragover', (e) => {
			const drop = target(e);
			if (!drop) return;
			e.preventDefault();
			clearMarks();
			drop.tab.el.addClass(drop.after ? 'drop-after' : 'drop-before');
		});
		this.registerDomEvent(tabsEl, 'drop', (e) => {
			const drop = target(e);
			if (drop && this.dragged) {
				e.preventDefault();
				this.moveTab(this.dragged, drop.tab, drop.after);
			}
			clearMarks();
		});
		this.registerDomEvent(tabsEl, 'dragend', () => {
			this.dragged = null;
			clearMarks();
		});
	}

	private moveTab(tab: BrowserTab, target: BrowserTab, after: boolean) {
		this.tabs.splice(this.tabs.indexOf(tab), 1);
		this.placeTab(tab, this.tabs.indexOf(target) + (after ? 1 : 0));
	}

	/** Pinning moves the tab to the end of the pinned tabs, unpinning to the start of the others, as in Chrome. */
	private togglePin(tab: BrowserTab) {
		this.tabs.splice(this.tabs.indexOf(tab), 1);
		tab.setPinned(!tab.pinned);
		this.placeTab(tab, this.pinnedCount());
	}

	private pinnedCount() {
		return this.tabs.filter((t) => t.pinned).length;
	}

	/** Inserts a tab that is not in the list at `index`. */
	private placeTab(tab: BrowserTab, index: number) {
		this.tabs.splice(index, 0, tab);
		// Only the tab bar entry moves. Moving a webview in the DOM would reload its page.
		this.tabsEl?.insertBefore(tab.el, this.tabs[index + 1]?.el ?? null);
		void this.app.workspace.requestSaveLayout();
	}

	private restore(saved: SavedTabs, force = false) {
		// Obsidian can pass back the state it already has; do not reload every page for that.
		const same =
			saved.tabs.length === this.tabs.length && saved.tabs.every((t, i) => t.url === this.tabs[i]!.url && !!t.pinned === this.tabs[i]!.pinned);
		if (same && !force) return;
		for (const tab of this.tabs) tab.destroy();
		this.tabs = [];
		this.active = null;
		for (const t of saved.tabs) this.openTab(t.url, false, undefined, t);
		const active = this.tabs[Math.min(Math.max(saved.active, 0), this.tabs.length - 1)];
		if (active) this.activate(active);
	}

	private showUrl(force = false) {
		const tab = this.active;
		if (!tab || (!force && this.addressEl.ownerDocument.activeElement === this.addressEl)) return;
		this.addressEl.value = tab.typed ?? (tab.url === BLANK ? '' : tab.url);
	}

	updateButtons() {
		const tab = this.active;
		this.backEl.disabled = !tab?.ready || !tab.webview.canGoBack();
		this.forwardEl.disabled = !tab?.ready || !tab.webview.canGoForward();
		const loading = !!tab?.loading;
		setIcon(this.reloadEl, loading ? 'x' : 'rotate-cw');
		setTooltip(this.reloadEl, loading ? 'Stop' : 'Reload');
		this.errorEl.toggleClass('is-visible', !!tab?.error);
		this.errorTitleEl.setText(tab?.error?.title ?? '');
		this.errorDetailEl.setText(tab?.error?.detail ?? '');
		const blocked = tab ? googleSignInBlocked(tab.url) : null;
		this.noticeTarget = blocked ?? '';
		this.noticeEl.toggleClass('is-visible', !!blocked);
		const bookmarkable = !!tab && tab.url !== BLANK;
		const starred = bookmarkable && this.plugin.isBookmarked(tab.url);
		this.starEl.disabled = !bookmarkable;
		this.starEl.toggleClass('is-bookmarked', starred);
		setTooltip(this.starEl, starred ? 'Remove bookmark' : 'Bookmark this page');
	}

	/** The active tab's page, or null on a blank tab. */
	currentPage() {
		const tab = this.active;
		return tab && tab.url !== BLANK ? { url: tab.url, title: tab.title } : null;
	}

	private toggleBookmark() {
		const tab = this.active;
		if (tab && tab.url !== BLANK) void this.plugin.toggleBookmark(tab.url, tab.title);
	}

	private openBookmarks() {
		new BookmarksModal(this.app, this.plugin, (url, newTab) => {
			if (newTab) this.openTab(url, false, this.active ?? undefined);
			else this.active?.navigate(url);
		}).open();
	}

	private openMenu(anchor: HTMLElement) {
		const tab = this.active;
		if (!tab) return;
		// Ctrl+scroll or pinch can change the zoom inside the page.
		if (tab.ready) tab.zoom = tab.webview.getZoomFactor();
		const menu = new Menu();
		menu.addItem((i) => i.setTitle('Zoom in').setIcon('zoom-in').onClick(() => tab.zoomBy(1)));
		menu.addItem((i) => i.setTitle('Zoom out').setIcon('zoom-out').onClick(() => tab.zoomBy(-1)));
		menu.addItem((i) =>
			i
				.setTitle(`Reset zoom (now ${Math.round(tab.zoom * 100)}%)`)
				.setIcon('rotate-ccw')
				.onClick(() => tab.setZoom(1)),
		);
		menu.addSeparator();
		const labels: Record<WebsiteTheme, string> = {
			auto: 'Website theme: auto (follow Obsidian)',
			light: 'Website theme: light',
			dark: 'Website theme: dark',
		};
		for (const theme of THEMES) {
			menu.addItem((i) =>
				i
					.setTitle(labels[theme])
					.setChecked(tab.effectiveTheme === theme)
					.onClick(() => tab.setTheme(theme)),
			);
		}
		menu.addSeparator();
		menu.addItem((i) => i.setTitle('Find in page…').setIcon('search').onClick(() => this.openFind()));
		menu.addItem((i) =>
			i
				.setTitle('Clip page to vault')
				.setIcon('scissors')
				.setDisabled(tab.url === BLANK)
				.onClick(() => void this.clipPage()),
		);
		menu.addSeparator();
		const starred = tab.url !== BLANK && this.plugin.isBookmarked(tab.url);
		menu.addItem((i) =>
			i
				.setTitle(starred ? 'Remove bookmark' : 'Bookmark this page')
				.setIcon('star')
				.setDisabled(tab.url === BLANK)
				.onClick(() => this.toggleBookmark()),
		);
		menu.addItem((i) => i.setTitle('Bookmarks…').setIcon('bookmark').onClick(() => this.openBookmarks()));
		menu.addItem((i) =>
			i
				.setTitle('Import bookmarks from Chrome…')
				.setIcon('download')
				.onClick(() => this.plugin.openChromeImport()),
		);
		menu.addSeparator();
		menu.addItem((i) =>
			i
				.setTitle('Open in default browser')
				.setIcon('external-link')
				.setDisabled(!/^https?:/i.test(tab.url))
				.onClick(() => void getRemote()?.shell.openExternal(tab.url)),
		);
		menu.addSeparator();
		menu.addItem((i) => i.setTitle('Clear cache').setIcon('eraser').onClick(() => void this.plugin.clearCache()));
		menu.addItem((i) =>
			i
				.setTitle('Delete all stored data…')
				.setIcon('trash-2')
				.setWarning(true)
				.onClick(() => this.plugin.confirmDeleteAllData()),
		);
		menu.addSeparator();
		menu.addItem((i) => i.setTitle('Settings').setIcon('settings').onClick(() => this.plugin.openSettings()));
		const rect = anchor.getBoundingClientRect();
		menu.showAtPosition({ x: rect.right, y: rect.bottom, left: true }, anchor.ownerDocument);
	}

	private updateHeader(force = false) {
		// None of these are in the public API. updateHeader refreshes the Obsidian tab title,
		// titleEl is the view header title, tabHeaderInnerIconEl is the Obsidian tab icon.
		const title = this.getDisplayText();
		const favicon = this.plugin.settings.faviconInTab ? (this.active?.favicon ?? '') : '';
		if (!force && title === this.header.title && favicon === this.header.favicon) return;
		this.header = { title, favicon };
		(this as unknown as { titleEl?: HTMLElement }).titleEl?.setText(title);
		const leaf = this.leaf as unknown as { updateHeader?: () => void; tabHeaderInnerIconEl?: HTMLElement };
		leaf.updateHeader?.();
		// Set after updateHeader, which may reset the icon to getIcon().
		if (leaf.tabHeaderInnerIconEl) setFavicon(leaf.tabHeaderInnerIconEl, favicon);
	}

	private button(parent: HTMLElement, icon: string, label: string, onClick: () => void) {
		const el = parent.createEl('button', { cls: 'clickable-icon web-browser-button' });
		setIcon(el, icon);
		setTooltip(el, label);
		this.registerDomEvent(el, 'click', onClick);
		return el;
	}
}
