# Release a new version

Create a GitHub release with the install artifacts. The release workflow is
`.github/workflows/release.yml`. It runs when you push a `v*` tag.

There is no npm publication. Each release carries two assets:

- `mcr.tgz` — a copy under a stable name. `releases/latest/download/mcr.tgz`
  always answers the newest release, so `mcr upgrade` needs no lookup.
- `fix-parrot-mcr-X.Y.Z.tgz` — the versioned tarball from `npm pack`, for a
  pinned install.

## Configure the repository

Set these rulesets once, in *Settings* → *Rulesets*.

1. Branch ruleset for `main`:

   - Require a pull request before merging.
   - Require status checks to pass: `check`.

2. Tag ruleset for `v*`:

   - Restrict creations, so only admins create release tags.
   - Restrict updates.
   - Restrict deletions.

Tag the merge commit on `main`. The workflow does not check the branch of
the tag.

## Cut a release

1. Update `CHANGELOG.md`. Move the entries of `Unreleased` to a new
   `## X.Y.Z - YYYY-MM-DD` section and leave `Unreleased` empty. The release
   body is that section, so the tag needs it: a tag whose version has no
   section stops the run.
2. Set the new version in every place that pins it:

   - `package.json`, field `version`
   - `package-lock.json`, the two root `version` fields
   - `skills/operating-mcr/SKILL.md`, field `metadata.version`

   The build copies the `package.json` version into the artifact's
   `MCR_VERSION`, so `src/core.ts` needs no edit.

3. Run the checks, then commit on a branch:

   ```bash
   npm run check
   git switch -c release/vX.Y.Z
   git add -A
   git commit -m "Release vX.Y.Z"
   git push -u origin release/vX.Y.Z
   ```

4. Open a pull request and merge it after `check` passes.
5. Update `main` and wait for the `check` run of the merge commit. It
   must pass.
6. Create the tag on `main` and push it:

   ```bash
   git switch main
   git pull --ff-only
   git tag vX.Y.Z
   git push origin vX.Y.Z
   ```

7. Open the `release` workflow run in the *Actions* tab. The run does these
   steps in order:

   - It checks the tag against `package.json`.
   - It packs the tarball and copies it to `mcr.tgz`.
   - It builds the release body: the `CHANGELOG.md` section of the tag, then
     the install command for the tagged tarball.
   - It creates a draft release and uploads both assets. A draft is hidden,
     and `releases/latest` still answers the previous release.
   - It unpacks the tarball, runs `mcr --version`, and compares the answer
     with the tag.
   - It publishes the release as the latest one.

   A run that stops before the last step leaves a draft. Fix the cause and
   run the workflow again on the same tag: the draft is reused.

## Verify the release

1. Check that the release carries `mcr.tgz` and
   `fix-parrot-mcr-X.Y.Z.tgz`.
2. Check that the release body prints the `CHANGELOG.md` section of `vX.Y.Z`
   and the install command for the tagged tarball. A body that prints
   `latest` teaches the wrong version.
3. Check the stable URL (the `MCR_TARBALL_URL` in `src/pins.ts`):

   ```bash
   curl -fsSLI https://github.com/fix-parrot/mcp-secret-isolation/releases/latest/download/mcr.tgz
   ```

   The answer must be `200`.
4. Install on a fresh macOS virtual machine with the install command in
   [README *Quick start*](../../README.md#quick-start), and run `mcr doctor`.
   Do not run `mcr install` on the development machine.

5. Check `mcr upgrade` on that virtual machine. It downloads `mcr.tgz`,
   installs the new copy in a temporary prefix, runs `mcr install` from it, and
   then moves the router pin.

## Notes

- The tag must match `package.json` exactly. Otherwise the run stops before
  it builds the tarball.
- The workflow does not run the tests. The protection rule on `main` must
  require the `check` status, so every merged commit passed it.
- The release body prints the command for its tag. README *Quick start*
  prints the stable command. `tests/release-workflow.test.js` compares their
  shape and the stable asset name, so a change to one command alone fails
  `check`.
- The release body needs the `CHANGELOG.md` section of the tag.
  `scripts/release-notes.js` reads it, and a version with no section or an
  empty one stops the run before the draft.
- A squash or rebase merge creates a new commit. Wait for its `check` run
  before you tag it.
- `check.yml` skips tag pushes, so a tag starts one run, not two.
- The release job runs only in `fix-parrot/mcp-secret-isolation`. A tag in
  a fork stops there.
- The asset name `mcr.tgz` is a contract: `src/pins.ts` builds
  `MCR_TARBALL_URL` from it. Do not rename it.
- The tarball check runs before the publish step, so a broken artifact
  leaves a draft. If a published asset breaks later, add a replacement
  asset: the release keeps its tag. A broken version needs a new tag.
