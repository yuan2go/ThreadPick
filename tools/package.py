"""Build a platform bundle from the current native release."""
import pathlib
import platform
import plistlib
import shutil
import tarfile
import zipfile

root = pathlib.Path(__file__).resolve().parents[1]
system = {"Darwin":"macOS", "Windows":"Windows", "Linux":"Linux"}[platform.system()]
arch = {"arm64":"arm64","aarch64":"arm64","x86_64":"x64","amd64":"x64"}[platform.machine().lower()]
name = f"ThreadPick-{system}-{arch}"
base = root / "dist"
work = base / name
if work.exists():
    shutil.rmtree(work)
work.mkdir(parents=True)
program = root / "target" / "release" / ("threadpick.exe" if system=="Windows" else "threadpick")
binary = work / ("ThreadPick.exe" if system=="Windows" else "ThreadPick")
if system=="macOS":
    contents = work / "ThreadPick.app" / "Contents"
    (contents / "MacOS").mkdir(parents=True)
    binary = contents / "MacOS" / "ThreadPick"
    (contents / "Info.plist").write_bytes(plistlib.dumps({
        "CFBundleName":"ThreadPick", "CFBundleDisplayName":"ThreadPick",
        "CFBundleIdentifier":"io.github.yuan2go.threadpick",
        "CFBundleExecutable":"ThreadPick", "CFBundlePackageType":"APPL",
        "CFBundleVersion":"1","CFBundleShortVersionString":"0.1.0"
    }))
shutil.copy2(program,binary)
binary.chmod(0o755)
shutil.copytree(root/"extension",work/"extension")
shutil.copy2(root/"README.md",work/"README.md")
if system=="Windows":
    path=base/(name+".zip")
    with zipfile.ZipFile(path,"w",zipfile.ZIP_DEFLATED) as z:
        for p in sorted(work.rglob("*")):
            if p.is_file():
                z.write(p,p.relative_to(base))
else:
    path=base/(name+".tar.gz")
    with tarfile.open(path,"w:gz") as t:
        t.add(work,arcname=work.name)
print(path.name)
