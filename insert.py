#!/usr/bin/env python3
"""
Import projects into the API from an export archive.

The archive is the zip produced by the "download" button on /projects
(GET /api/projects/export):

    projects.json          list of projects, imageUrl.grid/list -> "images/<file>"
    images/<file>          the project images

A plain projects.json (no images) is also accepted.

Usage:
    python3 insert.py projects-2026-12-01.zip
    python3 insert.py projects.zip --api http://localhost:3100/api -u admin

Credentials: --username/--password, or ADMIN_USERNAME / ADMIN_PASSWORD env
vars, otherwise prompted.
"""
import argparse
import getpass
import json
import mimetypes
import os
import sys
import zipfile

import requests

DEFAULT_API = os.environ.get("API_URL", "http://localhost:3100/api")

PROJECT_FIELDS = ("title", "description", "link", "date", "tags", "technologies")


def login(api, username, password):
    """Log in and return the session cookie value."""
    resp = requests.post(
        f"{api}/auth/login",
        json={"username": username, "password": password},
        timeout=15,
    )
    if resp.status_code != 200:
        sys.exit(f"Login failed ({resp.status_code}): {resp.text}")
    # The cookie is flagged Secure, so requests' cookie jar would not resend it
    # over plain http://localhost: pass it explicitly instead.
    token = resp.cookies.get("session")
    if not token:
        sys.exit("Login succeeded but no session cookie was returned")
    return token


def load_archive(path):
    """Return (projects, read_image) where read_image(name) -> bytes | None."""
    if zipfile.is_zipfile(path):
        zf = zipfile.ZipFile(path)
        names = set(zf.namelist())
        if "projects.json" not in names:
            sys.exit("Archive does not contain projects.json")
        projects = json.loads(zf.read("projects.json").decode("utf-8"))

        def read_image(name):
            return zf.read(name) if name and name in names else None

        return projects, read_image

    with open(path, encoding="utf-8") as f:
        projects = json.load(f)
    return projects, lambda name: None


def image_part(field, name, read_image):
    data = read_image(name)
    if data is None:
        if name:
            print(f"   ⚠️  {field}: '{name}' not found in archive, skipped")
        return None
    filename = os.path.basename(name)
    mime = mimetypes.guess_type(filename)[0] or "application/octet-stream"
    return (field, (filename, data, mime))


def insert_projects(api, token, projects, read_image):
    headers = {"Cookie": f"session={token}"}
    ok = failed = 0

    for project in projects:
        title = project.get("title", "<untitled>")
        data = {k: project[k] for k in PROJECT_FIELDS if k in project}
        image_url = project.get("imageUrl") or {}

        files = [("projectData", (None, json.dumps(data), "application/json"))]
        for field, key in (("gridImage", "grid"), ("listImage", "list")):
            part = image_part(field, image_url.get(key), read_image)
            if part:
                files.append(part)

        try:
            resp = requests.post(f"{api}/projects", headers=headers, files=files, timeout=60)
        except requests.RequestException as e:
            print(f"❌ Error adding project {title}: {e}")
            failed += 1
            continue

        if resp.status_code in (200, 201):
            print(f"✅ Added project: {title}")
            ok += 1
        else:
            print(f"❌ Failed to add project: {title} ({resp.status_code}) {resp.text}")
            failed += 1
            if resp.status_code == 401:
                sys.exit("Session rejected, aborting")

    print(f"\nSummary: {ok} projects added successfully, {failed} failed")
    return failed == 0


def main():
    parser = argparse.ArgumentParser(description="Import projects from an export zip")
    parser.add_argument("archive", help="projects-*.zip exported from the site (or a projects.json)")
    parser.add_argument("--api", default=DEFAULT_API, help=f"API base URL (default: {DEFAULT_API})")
    parser.add_argument("-u", "--username", default=os.environ.get("ADMIN_USERNAME"))
    parser.add_argument("-p", "--password", default=os.environ.get("ADMIN_PASSWORD"))
    args = parser.parse_args()

    api = args.api.rstrip("/")
    username = args.username or input("Username: ")
    password = args.password or getpass.getpass("Password: ")

    projects, read_image = load_archive(args.archive)
    print(f"Importing {len(projects)} projects into {api}...\n")

    token = login(api, username, password)
    sys.exit(0 if insert_projects(api, token, projects, read_image) else 1)


if __name__ == "__main__":
    main()
