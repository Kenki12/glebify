(() => {
    function shuffle(tracks) {
        const shuffled = [...tracks];
        for (let index = shuffled.length - 1; index > 0; index--) {
            const randomIndex = Math.floor(Math.random() * (index + 1));
            [shuffled[index], shuffled[randomIndex]] = [shuffled[randomIndex], shuffled[index]];
        }
        return shuffled;
    }

    let shuffling = false;
    globalThis.Glebify.register("shuffle", ({ spotify, addPlaylistMenuAction }) => {
        addPlaylistMenuAction({
            label: "Перемешать с gluff+",
            async run(playlistUri) {
                if (shuffling) return;
                shuffling = true;
                let stage = "Чтение плейлиста";
                try {
                    const tracks = await spotify.readTracks(playlistUri);
                    if (!tracks.length) return "В плейлисте нет доступных треков.";
                    stage = "Запуск перемешанной очереди";
                    const count = await spotify.playInOrder(shuffle(tracks), playlistUri);
                    return `Перемешано треков — ${count}`;
                } catch (error) {
                    throw new Error(`${stage}: ${error?.message ?? String(error)}`, { cause: error });
                } finally {
                    shuffling = false;
                }
            },
        });
    });
})();
