"""Package the Safari web extension in a native macOS app with Xcode.

Usage:
  python3 build_safari.py             # generate the project and build the app
  python3 build_safari.py --no-build  # generate the project for opening in Xcode

Environment:
  SAFARI_BUNDLE_ID  reverse-DNS bundle identifier for the containing app
"""
import argparse
import os
import runpy
import shutil
import subprocess
import sys
from pathlib import Path


ROOT = Path(__file__).resolve().parent
EXTENSION = ROOT / "dist" / "safari"
PROJECT_DIR = ROOT / "build" / "safari-xcode"
APP_NAME = "ChatGPT Markdown Export"
BUNDLE_ID = os.environ.get("SAFARI_BUNDLE_ID", "com.thekester.ChatGPTMarkdownExport")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--no-build", action="store_true", help="generate the Xcode project without building the app")
    args = parser.parse_args()

    if sys.platform != "darwin" or not shutil.which("xcrun"):
        print("The Safari app build requires macOS with Xcode installed.", file=sys.stderr)
        return 2

    runpy.run_path(str(ROOT / "build.py"), run_name="__main__")

    shutil.rmtree(PROJECT_DIR, ignore_errors=True)
    PROJECT_DIR.parent.mkdir(parents=True, exist_ok=True)
    subprocess.run([
        "xcrun", "safari-web-extension-packager", str(EXTENSION),
        "--project-location", str(PROJECT_DIR),
        "--app-name", APP_NAME,
        "--bundle-identifier", BUNDLE_ID,
        "--swift", "--copy-resources", "--no-open", "--no-prompt", "--force", "--macos-only",
    ], check=True)

    projects = list(PROJECT_DIR.rglob("*.xcodeproj"))
    if not projects:
        print(f"Xcode project was not created in {PROJECT_DIR}", file=sys.stderr)
        return 1
    project = projects[0]
    print("OK", project.relative_to(ROOT))
    if args.no_build:
        return 0

    subprocess.run([
        "xcodebuild", "-project", str(project), "-scheme", APP_NAME,
        "-configuration", "Release", "-derivedDataPath", str(PROJECT_DIR / "DerivedData"),
        "CODE_SIGN_IDENTITY=-", "CODE_SIGN_STYLE=Manual", "DEVELOPMENT_TEAM=", "build",
    ], check=True)
    products = PROJECT_DIR / "DerivedData" / "Build" / "Products" / "Release"
    apps = list(products.glob("*.app"))
    if not apps:
        print(f"Xcode app was not created in {products}", file=sys.stderr)
        return 1
    print("OK", apps[0].relative_to(ROOT))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
