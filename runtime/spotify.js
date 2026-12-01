// The Spotify-specific code lives here. Add-ons use the smaller Glebify API.
(() => {
    let services = {};
    let libraryMenu;

    function optional(label, read) {
        try {
            return read();
        } catch (error) {
            console.debug(`Glebify: Spotify ${label} is unavailable`, error);
            return undefined;
        }
    }

    function Connect({ load, player }) {
        // These bindings match the desktop snapshot checked by glebify.py.
        const { useContext, useEffect } = load(62515);
        const playlist = optional("playlist provider", () => load(65160).T());
        const listPlatform = optional("list platform", () => load(53908).m());
        const library = optional("library provider", () => load(33846).f());
        const route = optional("router", () => load(56975).zy());
        const graph = optional("album provider", () => useContext(load(41404).j));
        const albumQuery = optional("album query", () => load(45181).J);
        useEffect(() => {
            services = { player, playlist, listPlatform, library, route, graph, albumQuery };
        }, [player, playlist, listPlatform, library, route, graph, albumQuery]);
        return null;
    }

    function normalizeSource(value) {
        const input = value.trim();
        if (input === "/collection/tracks" || input === "spotify:collection:tracks") {
            return "spotify:collection:tracks";
        }

        const direct = /^(?:spotify:|\/)(playlist|album)[:/]([a-zA-Z0-9]{22})\/?$/.exec(input);
        if (direct) return `spotify:${direct[1]}:${direct[2]}`;

        if (input.startsWith("https://open.spotify.com/")) {
            const { pathname } = new URL(input);
            return normalizeSource(pathname.replace(/^\/intl-[a-zA-Z-]+\//, "/"));
        }
        return null;
    }

    function isPlaylistUri(uri) {
        return typeof uri === "string" && /^spotify:playlist:[a-zA-Z0-9]{22}$/.test(uri);
    }

    function playlistMenu(renderer, menu) {
        const { uri } = menu.props;
        if (!isPlaylistUri(uri)) return menu;
        const marker = renderer.jsx("span", { hidden: true, "data-glebify-playlist": uri });
        return renderer.jsxs(renderer.Fragment, { children: [menu, marker] });
    }

    function useLibraryPlaylistMenu(react, uri, ready) {
        react.useLayoutEffect(() => {
            if (!ready || !isPlaylistUri(uri)) return;
            const menu = { uri };
            libraryMenu = menu;
            document.dispatchEvent(new Event("glebify-library-menu-change"));
            return () => {
                if (libraryMenu === menu) {
                    libraryMenu = undefined;
                    document.dispatchEvent(new Event("glebify-library-menu-change"));
                }
            };
        }, [uri, ready]);
    }

    async function readAll(loadPage, mapTrack = (track) => track.uri) {
        const tracks = [];
        const limit = 100;
        let offset = 0;
        let total;
        let pageLength;

        do {
            const page = await loadPage({ offset, limit });
            if (!Array.isArray(page?.items)) throw new Error("Spotify не вернул список треков.");
            pageLength = page.items.length;
            if (!pageLength) break;

            for (const item of page.items) {
                const track = item?.track ?? item;
                if (item?.isPlayable === false || track?.isPlayable === false ||
                    item?.playability?.playable === false || track?.playability?.playable === false) continue;
                if (/^spotify:(track|local|episode):/.test(track?.uri ?? "")) tracks.push(mapTrack(track, item));
            }
            offset += pageLength;
            total = page.totalLength ?? page.totalCount ?? page.total ?? total;
        } while (Number.isFinite(total) ? offset < total : pageLength >= limit);

        return tracks;
    }

    function missingShow(error) {
        return /Failed to lookup show metadata.*spotify:show:/is.test(error?.message ?? String(error));
    }

    async function readPlaylist(source, mapTrack) {
        const { playlist, listPlatform } = services;
        const providers = [...new Set([playlist, listPlatform])].filter((api) => api?.getContents);
        let [provider, alternate] = providers;
        if (!provider) throw new Error("Список треков пока недоступен. Дождись загрузки Spotify.");
        let failedRanges = 0;
        const getRange = (api, offset, limit) => api.getContents(source, {
            offset,
            limit,
            trackExtensions: [],
            decorateShowForPodcastChapters: false,
        });

        async function readRange(offset, limit) {
            try {
                return await getRange(provider, offset, limit);
            } catch (error) {
                if (!missingShow(error)) throw error;
                if (alternate) {
                    try {
                        const page = await getRange(alternate, offset, limit);
                        [provider, alternate] = [alternate, provider];
                        return page;
                    } catch (alternateError) {
                        if (!missingShow(alternateError)) alternate = undefined;
                    }
                }
                if (++failedRanges > 32) throw error;
            }

            // A broken episode can reject a whole page. Keep its slot so subsequent offsets still match Spotify.
            if (limit === 1) return { items: [null] };
            const half = Math.floor(limit / 2);
            const left = await readRange(offset, half);
            if (left.items.length < half || offset + half >= left.totalLength) return left;
            const right = await readRange(offset + half, limit - half);
            return { items: [...left.items, ...right.items], totalLength: right.totalLength ?? left.totalLength };
        }

        return readAll(({ offset, limit }) => readRange(offset, limit), mapTrack);
    }

    function readPlaylistItems(source) {
        return readPlaylist(source, (track, item) => ({ uri: track.uri, uid: item.uid ?? track.uid }));
    }

    async function readTracks(source) {
        if (source.startsWith("spotify:playlist:") &&
            (services.playlist?.getContents || services.listPlatform?.getContents)) {
            return readPlaylist(source);
        }
        if (source === "spotify:collection:tracks" && services.library?.getTracks) {
            return readAll((page) => services.library.getTracks(page));
        }
        if (source.startsWith("spotify:album:") && services.graph?.request && services.albumQuery) {
            return readAll(async (page) => {
                const { data, errors } = await services.graph.request(services.albumQuery, { uri: source, ...page });
                if (errors?.length) throw new Error(errors[0].message);
                const album = data?.albumUnion;
                if (album?.playability?.playable === false) return { items: [] };
                return album?.tracksV2 ?? album?.tracks;
            });
        }
        throw new Error("Источник недоступен. Открой Spotify и дождись загрузки плеера.");
    }

    async function queueRevision(player, queue) {
        for (let attempt = 0; attempt < 20; attempt++) {
            const state = player.getState?.();
            const cached = queue._queue;
            const internal = cached?.queueRevision != null ? cached : await queue.getInternalQueue?.();
            if (state?.sessionId && internal?.queueRevision != null && Array.isArray(internal.prevTracks)) {
                return { sessionId: state.sessionId, queueRevision: internal.queueRevision, prevTracks: internal.prevTracks };
            }
            await new Promise((resolve) => setTimeout(resolve, 100));
        }
        throw new Error("Spotify не предоставил активную сессию и ревизию очереди.");
    }

    async function playPlaylistOrder(player, queue, client, uris, source) {
        // Follow Shuffle+'s queue protocol: context tracks, a terminating marker, then skip.
        // https://github.com/spicetify/cli/blob/main/Extensions/shuffle%2B.js
        const startsPlayback = !player.getState?.()?.item?.uri;
        if (startsPlayback) await player.play({ uri: uris[0] }, {}, {});
        const { sessionId, queueRevision: revision, prevTracks } = await queueRevision(player, queue);
        const upcoming = startsPlayback ? uris.slice(1) : uris;
        const nextTracks = upcoming.concat("spotify:delimiter").map((uri) => ({
            contextTrack: { uri, uid: "", metadata: { is_queued: "false" } },
            provider: "context",
            removed: [],
            blocked: [],
        }));

        await client.setQueue({ nextTracks, prevTracks, queueRevision: revision });
        if (player.getState?.()?.sessionId !== sessionId) {
            throw new Error("Spotify уже переключился на другой источник воспроизведения.");
        }
        await player.updateContext(sessionId, { uri: source, url: `context://${source}` });
        if (!startsPlayback) await player.skipToNext();
    }

    async function playInOrder(tracks, source) {
        const { player } = services;
        if (!tracks.length) return 0;
        const queue = player?._queue;
        const client = [queue?._client, queue?._contextPlayer, queue].find((api) => typeof api?.setQueue === "function");
        if (!player?.play || !player.updateContext || !player.skipToNext || !client) {
            throw new Error("В этой версии Spotify недоступен интерфейс очереди Shuffle+.");
        }
        const uris = tracks.map((track) => typeof track === "string" ? track : track.uri);
        const context = source ?? uris[0];

        try {
            await playPlaylistOrder(player, queue, client, uris, context);
            return uris.length;
        } catch (error) {
            if (!missingShow(error)) throw error;
            const songs = uris.filter((uri) => !uri.startsWith("spotify:episode:"));
            if (!songs.length || songs.length === uris.length) throw error;
            await playPlaylistOrder(player, queue, client, songs, context);
            return songs.length;
        }
    }

    globalThis.GlebifySpotify = Object.freeze({
        Connect,
        playlistMenu,
        useLibraryPlaylistMenu,
        libraryPlaylistUri: () => libraryMenu?.uri,
        api: Object.freeze({
            currentSource: () => normalizeSource(services.route?.pathname ?? location.pathname),
            normalizeSource,
            readTracks,
            readPlaylistItems,
            playInOrder,
        }),
    });
})();
