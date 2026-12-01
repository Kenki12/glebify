// Glebify add-on loader and catalog UI.
(() => {
    const catalog = globalThis.GlebifyCatalog;
    const bridge = globalThis.GlebifySpotify;
    const spotify = bridge.api;
    const factories = new Map();
    const playlistActions = new Set();
    const preferenceKey = "glebify.enabled.v1";
    let preferences = {};
    try {
        const saved = JSON.parse(localStorage.getItem(preferenceKey));
        if (saved && typeof saved === "object") preferences = saved;
    } catch (error) {
        console.debug("Glebify: could not read preferences", error);
    }

    function register(id, activate) {
        if (!catalog.some((addon) => addon.id === id) || typeof activate !== "function" || factories.has(id)) {
            throw new Error(`Invalid Glebify add-on registration: ${id}`);
        }
        factories.set(id, activate);
    }

    globalThis.Glebify = Object.freeze({ register });

    function element(tag, attributes = {}, text = "") {
        const node = document.createElement(tag);
        for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
        node.textContent = text;
        return node;
    }

    async function getFactory(addon) {
        if (!factories.has(addon.id)) {
            await new Promise((resolve, reject) => {
                const script = element("script", { src: addon.entry });
                script.onload = () => {
                    script.remove();
                    resolve();
                };
                script.onerror = () => {
                    script.remove();
                    reject(new Error("Не удалось загрузить аддон."));
                };
                document.head.append(script);
            });
        }
        const factory = factories.get(addon.id);
        if (!factory) throw new Error("Аддон не зарегистрировался в Glebify.");
        return factory;
    }

    function addAction(container, status, { label, run, field }) {
        const form = element("form", { class: "glebify-action" });
        const button = element("button", { type: "submit" }, label);
        let input;
        if (field) {
            input = element("input", {
                type: "text", "aria-label": field.label, placeholder: field.placeholder, autocomplete: "off",
            });
            form.append(input);
        }
        form.append(button);
        form.addEventListener("submit", async (event) => {
            event.preventDefault();
            if (button.disabled) return;
            button.disabled = true;
            status.textContent = "";
            try {
                status.textContent = await run(input?.value ?? "") ?? "";
            } catch (error) {
                status.textContent = error?.message ?? String(error);
                console.error("Glebify: action failed", error);
            } finally {
                button.disabled = false;
            }
        });
        container.append(form);
    }

    function addCatalogRow(list, addon) {
        const card = element("li", { class: "glebify-card" });
        const heading = element("div", { class: "glebify-card-heading" });
        const title = element("h3", {}, addon.name);
        const version = element("span", { class: "glebify-version" }, addon.version);
        const toggle = element("input", {
            type: "checkbox", "aria-label": `Включить ${addon.name}`,
        });
        const description = element("p", {}, addon.description);
        const actions = element("div");
        const status = element("p", { class: "glebify-status", role: "status" });
        heading.append(title, version, toggle);
        card.append(heading, description, actions, status);
        list.append(card);

        const registeredActions = new Set();
        let dispose;

        function clearActions() {
            actions.replaceChildren();
            for (const action of registeredActions) playlistActions.delete(action);
            registeredActions.clear();
            schedulePlacement();
        }

        async function setEnabled(enabled, persist) {
            toggle.disabled = true;
            status.textContent = "";
            try {
                if (enabled) {
                    const activate = await getFactory(addon);
                    dispose = await activate(Object.freeze({
                        spotify,
                        addAction: (action) => addAction(actions, status, action),
                        addPlaylistMenuAction(action) {
                            registeredActions.add(action);
                            playlistActions.add(action);
                            schedulePlacement();
                        },
                    }));
                } else {
                    clearActions();
                    if (typeof dispose === "function") await dispose();
                    dispose = undefined;
                }
                toggle.checked = enabled;
                if (persist) {
                    preferences[addon.id] = enabled;
                    try {
                        localStorage.setItem(preferenceKey, JSON.stringify(preferences));
                    } catch (error) {
                        console.debug("Glebify: could not save preferences", error);
                    }
                }
            } catch (error) {
                clearActions();
                toggle.checked = false;
                status.textContent = error?.message ?? String(error);
                console.error(`Glebify: ${addon.id} could not be toggled`, error);
            } finally {
                toggle.disabled = false;
            }
        }

        toggle.addEventListener("change", () => void setEnabled(toggle.checked, true));
        if (preferences[addon.id] ?? addon.enabledByDefault) void setEnabled(true, false);
    }

    const open = element("button", {
        id: "glebify-launcher", type: "button", "aria-haspopup": "dialog",
        "aria-expanded": "false", popovertarget: "glebify-catalog",
    }, "Аддоны");
    const dialog = element("section", {
        id: "glebify-catalog", popover: "auto", role: "dialog", "aria-labelledby": "glebify-title",
    });
    const header = element("header");
    const close = element("button", { type: "button", "aria-label": "Закрыть каталог" }, "×");
    header.append(element("h2", { id: "glebify-title" }, "Аддоны Glebify"), close);
    const list = element("ul");
    const notice = element("p", { id: "glebify-notice", role: "status", hidden: "" });
    dialog.append(header, list);
    if (!catalog.length) dialog.append(element("p", {}, "В каталоге пока нет аддонов."));
    document.body.append(dialog, notice);

    let noticeTimeout;
    function showNotice(message) {
        notice.textContent = message;
        notice.hidden = false;
        clearTimeout(noticeTimeout);
        noticeTimeout = setTimeout(() => { notice.hidden = true; }, 4000);
    }

    function positionCatalog() {
        const { left, bottom } = open.getBoundingClientRect();
        const width = Math.min(350, innerWidth - 24);
        dialog.style.left = `${Math.max(12, Math.min(left, innerWidth - width - 12))}px`;
        dialog.style.top = `${bottom + 8}px`;
    }
    dialog.addEventListener("beforetoggle", (event) => {
        const opening = event.newState === "open";
        open.setAttribute("aria-expanded", String(opening));
        if (opening) positionCatalog();
    });
    close.addEventListener("click", () => {
        dialog.hidePopover();
        open.focus();
    });
    window.addEventListener("resize", () => {
        if (dialog.matches(":popover-open")) positionCatalog();
    });

    function placeLauncher() {
        const bar = document.querySelector('.wPTWE6ubGXmX2aeVyhzW, [data-testid="global-nav-bar"]');
        if (!bar) return;
        const home = bar.querySelector('.tJNs6e3G6zxX78DnJY6T, [data-testid="home-button"], a[href="/"]');
        const anchor = home?.closest("button, a") ?? home;
        if (anchor && anchor.previousElementSibling !== open) anchor.before(open);
    }

    const menuRows = new Map();
    function placePlaylistActions() {
        const popup = document.querySelector("#context-menu");
        const marker = popup?.querySelector("[data-glebify-playlist]");
        const source = marker?.getAttribute("data-glebify-playlist") ?? bridge.libraryPlaylistUri();
        const list = source && popup?.querySelector('[role="menu"], ul');
        const menu = list?.querySelector(':is(button, [role="menuitem"]):not(.glebify-menu-row *)') ? list : null;

        for (const [action, row] of menuRows) {
            if (!menu || row.parentElement !== menu || row.dataset.source !== source || !playlistActions.has(action)) {
                row.remove();
                menuRows.delete(action);
            }
        }
        if (!menu) return;

        for (const action of playlistActions) {
            if (menuRows.has(action)) continue;
            const row = element(menu.tagName === "UL" ? "li" : "div", { role: "none", class: "glebify-menu-row" });
            row.dataset.source = source;
            const button = element("button", { type: "button", role: "menuitem", tabindex: "-1" }, action.label);
            button.addEventListener("click", async () => {
                if (button.disabled) return;
                button.disabled = true;
                button.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true }));
                try {
                    const message = await action.run(source);
                    if (message) showNotice(message);
                } catch (error) {
                    showNotice(error?.message ?? String(error));
                    console.error("Glebify: playlist action failed", error);
                } finally {
                    button.disabled = false;
                }
            });
            row.append(button);
            menu.prepend(row);
            menuRows.set(action, row);
        }
    }

    let placementPending = false;
    function schedulePlacement() {
        if (placementPending) return;
        placementPending = true;
        requestAnimationFrame(() => {
            placementPending = false;
            placeLauncher();
            placePlaylistActions();
        });
    }

    document.addEventListener("glebify-library-menu-change", schedulePlacement);
    new MutationObserver(schedulePlacement).observe(document.body, { childList: true, subtree: true });
    schedulePlacement();
    catalog.forEach((addon) => addCatalogRow(list, addon));
})();
