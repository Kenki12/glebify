"""Install and remove the Glebify catalog in a desktop Spotify UI package."""

import argparse
import contextlib
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import sys
import tempfile
import zipfile


ROOT = Path(__file__).resolve().parent
PREFIX = "glebify/"
RECEIPT = PREFIX + "installation.json"
PLAYER_CHUNK = "5852.js"
# Spotify 1.3.11 desktop snapshot. Match the skip button component before adding a sibling.
PLAYER_HOOK = re.compile(
    r"(var V=a\(71544\),O=a\(51607\);let _=\(\{onClick:e,className:t,showDelayOnHover:a\}\)=>"
    r"\{let u=\(0,V\.z\)\(\),[^;]+;return\(0,l\.jsxs\)\(l\.Fragment,\{children:\[)"
)
CLIENT_MARKERS = {
    "639.js": ("a(65160)", "getContents(e,"),
    "xpui-routes-collection-songs.js": ("r(33846)", "(0,U.f)()", ".getTracks("),
    "dwp-watch-feed-view-container.js": ("w=a(45181)", "C=a(41404)", ")(C.j)", "await a(w.J"),
    "xpui-routes-album.js": ("o=t(56975)", "(0,o.zy)()"),
}
LIBRARY_CHUNK = "xpui-routes-your-library-x.js"
LIBRARY_MENU_COMPONENT = "let as=n.memo(function({reference:e,isPublished:t,"
LIBRARY_MENU_RETURN = ";return o&&(0,i.jsx)(y,{children:(0,i.jsxs)(S.W,{children:[!g&&"
# These call sites render Spotify's shared playlist context menu in this desktop build.
PLAYLIST_MENUS = {
    "4483.js": ("h.W,{uri:ed,isPublished:ex}",),
    "639.js": ("ev.W,{uri:e.item.uri}",),
    "6438.js": ("e3.W,{uri:e,trailing:i}", "e3.W,{uri:t}", "au.W,{uri:e.uri}"),
    "8865.js": ("h.W,{uri:w}", "d.W,{uri:e}"),
    "9090.js": ("eh.W,{uri:M,isPublished:a}",),
    "dwp-promptedPlaylists.js": ("tx.W,{uri:m}",),
    "xpui-root-dialogs.js": ("cr.W,{uri:e.uri}",),
    "xpui-routes-buddy-feed.js": ("X.W,{uri:e}",),
    "xpui-routes-recents.js": ("w.W,{uri:t}",),
}
PLAYER_COMPONENT = (
    "globalThis.GlebifySpotify ? "
    "(0,l.jsx)(globalThis.GlebifySpotify.Connect,{load:glebifyLoad,player:u}) : null,"
)


def spotify_apps():
    if sys.platform == "win32":
        return Path(os.environ["APPDATA"]) / "Spotify" / "Apps"
    if sys.platform == "darwin":
        return Path("/Applications/Spotify.app/Contents/Resources/Apps")
    return Path("/usr/share/spotify/Apps")


def sha256(path):
    with path.open("rb") as file:
        return hashlib.file_digest(file, "sha256").hexdigest()


def installed_hash(path):
    with zipfile.ZipFile(path) as archive:
        if RECEIPT not in archive.namelist():
            return None
        receipt = json.loads(archive.read(RECEIPT))
        digest = receipt["original_sha256"]
        if not isinstance(digest, str) or not re.fullmatch(r"[a-f0-9]{64}", digest):
            raise ValueError("Повреждены сведения об установке Glebify.")
        return digest


def read_client(archive):
    if any(entry.startswith(PREFIX) for entry in archive.namelist()):
        raise ValueError("Ожидался исходный пакет Spotify.")

    html = archive.read("index.html")
    player = archive.read(PLAYER_CHUNK).decode("utf-8")
    if (html.count(b"</head>") != 1 or b"/xpui-snapshot.js" not in html or
            b"spicetify" in html.lower() or "control-button-skip-forward" not in player or
            len(PLAYER_HOOK.findall(player)) != 1):
        raise ValueError("Эта сборка Spotify не подходит для текущей версии Glebify.")

    for path, markers in CLIENT_MARKERS.items():
        source = archive.read(path).decode("utf-8")
        if not all(marker in source for marker in markers):
            raise ValueError(f"Изменилась интеграция Spotify в {path}.")
    playlist_chunks = read_playlist_menus(archive)
    return html, player, playlist_chunks


def read_playlist_menus(archive):
    changes = {}
    source = archive.read(LIBRARY_CHUNK).decode("utf-8")
    if source.count(LIBRARY_MENU_COMPONENT) != 1 or source.count(LIBRARY_MENU_RETURN) != 1:
        raise ValueError(f"Изменилось меню плейлиста в {LIBRARY_CHUNK}.")
    # Keep Spotify's menu children intact. Track the mounted menu through its component lifecycle.
    source = source.replace(
        LIBRARY_MENU_COMPONENT, LIBRARY_MENU_COMPONENT.replace("let as=", "let glebifyMenuReact=n,as="), 1
    )
    library_hook = ";globalThis.GlebifySpotify?.useLibraryPlaylistMenu(glebifyMenuReact,s,!!o)"
    changes[LIBRARY_CHUNK] = source.replace(LIBRARY_MENU_RETURN, library_hook + LIBRARY_MENU_RETURN, 1).encode("utf-8")

    for path, menus in PLAYLIST_MENUS.items():
        source = archive.read(path).decode("utf-8")
        for menu in menus:
            pattern = re.compile(r"\(0,([\w$]+)\.jsx\)\(" + re.escape(menu) + r"\)")
            matches = list(pattern.finditer(source))
            if len(matches) != 1:
                raise ValueError(f"Изменилось меню плейлиста в {path}.")
            source = pattern.sub(
                lambda match: "(globalThis.GlebifySpotify?.playlistMenu??((_,menu)=>menu))"
                f"({match[1]},{match[0]})",
                source,
                count=1,
            )
        changes[path] = source.encode("utf-8")
    return changes


def addon_assets():
    catalog = []
    assets = {}
    for directory in sorted((ROOT / "addons").iterdir()):
        if not directory.is_dir():
            continue
        manifest = json.loads((directory / "manifest.json").read_text(encoding="utf-8"))
        addon_id = manifest["id"]
        if addon_id != directory.name or not re.fullmatch(r"[a-z0-9]+(?:-[a-z0-9]+)*", addon_id):
            raise ValueError(f"Некорректный id аддона в {directory.name}.")
        if (type(manifest["enabledByDefault"]) is not bool or manifest["apiVersion"] != 1 or
                any(not isinstance(manifest[key], str) or not manifest[key].strip()
                    for key in ("name", "description", "version"))):
            raise ValueError(f"Некорректный manifest.json в {directory.name}.")

        entry = PREFIX + f"addons/{addon_id}.js"
        assets[entry] = (directory / "main.js").read_bytes()
        catalog.append({key: manifest[key] for key in
                        ("id", "name", "version", "description", "enabledByDefault")})
        catalog[-1]["entry"] = "/" + entry
    assets[PREFIX + "catalog.js"] = (
        "globalThis.GlebifyCatalog = " + json.dumps(catalog, ensure_ascii=False) + ";\n"
    ).encode("utf-8")
    return assets, len(catalog)


@contextlib.contextmanager
def temporary_peer(path):
    descriptor, name = tempfile.mkstemp(prefix=".glebify-", dir=path.parent)
    os.close(descriptor)
    staged = Path(name)
    try:
        yield staged
    finally:
        staged.unlink(missing_ok=True)


@contextlib.contextmanager
def lock_archive(apps_dir):
    # An OS file lock is released even when an installer process is interrupted.
    with (apps_dir / ".glebify.lock").open("a+b") as lock:
        if sys.platform == "win32":
            import msvcrt

            lock.seek(0)
            msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
        else:
            import fcntl

            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        yield


def replace_with_copy(source, destination, expected_current=None):
    with temporary_peer(destination) as staged:
        shutil.copyfile(source, staged)
        shutil.copymode(source, staged)
        if expected_current and sha256(destination) != expected_current:
            raise ValueError("Spotify обновил пакет во время восстановления.")
        os.replace(staged, destination)


def build_package(original, staged, digest):
    assets, count = addon_assets()
    assets.update({
        PREFIX + "runtime.js": (ROOT / "glebify.js").read_bytes(),
        PREFIX + "spotify.js": (ROOT / "runtime" / "spotify.js").read_bytes(),
        PREFIX + "catalog.css": (ROOT / "runtime" / "catalog.css").read_bytes(),
        RECEIPT: json.dumps({"original_sha256": digest}).encode("utf-8"),
    })
    tags = (
        '<link rel="stylesheet" href="/glebify/catalog.css">'
        '<script defer src="/glebify/spotify.js"></script>'
        '<script defer src="/glebify/catalog.js"></script>'
        '<script defer src="/glebify/runtime.js"></script>'
    ).encode("utf-8")

    with zipfile.ZipFile(original) as source, zipfile.ZipFile(
            staged, "w", compression=zipfile.ZIP_DEFLATED) as target:
        html, player, playlist_chunks = read_client(source)
        changed = {
            **playlist_chunks,
            "index.html": html.replace(b"</head>", tags + b"</head>", 1),
            PLAYER_CHUNK: PLAYER_HOOK.sub(
                lambda match: match[0].replace("O=a(51607);", "O=a(51607),glebifyLoad=a;", 1)
                + PLAYER_COMPONENT,
                player,
                count=1,
            ).encode("utf-8"),
        }
        target.comment = source.comment
        for entry in source.infolist():
            info = entry.filename
            target.writestr(entry, changed[info] if info in changed else source.read(entry))
        for path, data in assets.items():
            target.writestr(path, data)
    return count


def apply(live, backup):
    recorded = installed_hash(live)
    if recorded and (not backup.is_file() or sha256(backup) != recorded):
        raise ValueError("Для этой установки Glebify не найдена исходная копия Spotify.")

    original = backup if recorded else live
    digest = recorded or sha256(live)
    live_digest = sha256(live) if recorded else digest

    with temporary_peer(live) as staged:
        count = build_package(original, staged, digest)
        with zipfile.ZipFile(staged) as package:
            broken = package.testzip()
        if broken:
            raise ValueError(f"Ошибка проверки файла {broken}.")
        if sha256(live) != live_digest:
            raise ValueError("Spotify обновил пакет во время установки. Повторите команду.")
        if not recorded:
            replace_with_copy(live, backup)
            if sha256(backup) != digest or sha256(live) != live_digest:
                raise ValueError("Исходный пакет изменился во время резервного копирования.")
        shutil.copymode(live, staged)
        os.replace(staged, live)
    print(f"Glebify установлен. Аддонов в каталоге: {count}. Откройте Spotify.")


def restore(live, backup):
    live_digest = sha256(live)
    recorded = installed_hash(live)
    if recorded is None:
        print("В этом пакете Glebify отсутствует.")
        return
    if not backup.is_file() or sha256(backup) != recorded:
        raise ValueError("Исходная копия отсутствует или повреждена.")
    replace_with_copy(backup, live, expected_current=live_digest)
    print("Исходный пакет Spotify восстановлен.")


def status(live):
    if installed_hash(live):
        print("Glebify установлен.")
        return
    with zipfile.ZipFile(live) as archive:
        read_client(archive)
    print("Пакет совместим с Glebify.")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=("status", "apply", "restore"))
    parser.add_argument("--apps-dir", type=Path, default=spotify_apps())
    args = parser.parse_args()
    live = args.apps_dir / "xpui.spa"
    backup = args.apps_dir / "xpui.glebify-original"

    try:
        if not live.is_file():
            raise ValueError(f"Не найден пакет Spotify: {live}")
        if args.command == "status":
            status(live)
        else:
            with lock_archive(args.apps_dir):
                if args.command == "apply":
                    apply(live, backup)
                else:
                    restore(live, backup)
    except (OSError, ValueError, KeyError, zipfile.BadZipFile) as error:
        print(f"Glebify: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
