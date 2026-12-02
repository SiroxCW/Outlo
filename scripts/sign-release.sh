#!/bin/bash
# Signs the packages of a release and writes its apt index, in the folder that holds them.
# The .rpm files get a signature of their own. apt trusts the .deb files through InRelease, which
# lists their checksums and is signed. apt reads that index from the release GitHub marks as
# latest (https://github.com/<repository>/releases/latest/download/), so every release carries
# its own, and the paths in it lead from https://github.com/<repository>/releases/ to the files.
# Needs PACKAGE_SIGNING_KEY (the private key, armored) and PACKAGE_SIGNING_PASSPHRASE, and gpg,
# rpmsign and apt-ftparchive.
# Usage: sign-release.sh <folder> <tag>
set -euo pipefail
dir=$(realpath "$1")
tag=$2
: "${PACKAGE_SIGNING_KEY:?is not set}" "${PACKAGE_SIGNING_PASSPHRASE:?is not set}"
shopt -s nullglob

work=$(mktemp -d)
export GNUPGHOME="$work/gnupg"
trap 'gpgconf --kill all 2>/dev/null; rm -rf "$work"' EXIT
mkdir -m 700 "$GNUPGHOME"
printf '%s' "$PACKAGE_SIGNING_PASSPHRASE" >"$work/passphrase"
gpg_flags=(--batch --yes --pinentry-mode loopback --passphrase-file "$work/passphrase")
gpg "${gpg_flags[@]}" --import <<<"$PACKAGE_SIGNING_KEY"
fingerprint=$(gpg --batch --with-colons --list-secret-keys | awk -F: '$1 == "fpr" { print $10; exit }')
[ -n "$fingerprint" ] || { echo "PACKAGE_SIGNING_KEY holds no private key"; exit 1; }
gpg --batch --armor --export "$fingerprint" >"$work/public.asc"

# The .rpm packages, checked afterwards against the public key alone.
rpms=("$dir"/*.rpm)
if [ ${#rpms[@]} -gt 0 ]; then
  rpmsign --addsign \
    --define "__gpg $(command -v gpg)" \
    --define "_gpg_path $GNUPGHOME" \
    --define "_gpg_name $fingerprint" \
    --define "_gpg_digest_algo sha256" \
    --define "_gpg_sign_cmd_extra_args --pinentry-mode loopback --passphrase-file $work/passphrase" \
    "${rpms[@]}"
  mkdir "$work/rpmdb"
  rpmkeys --dbpath "$work/rpmdb" --import "$work/public.asc"
  rpmkeys --dbpath "$work/rpmdb" --checksig "${rpms[@]}" | tee "$work/checks"
  if [ "$(grep -c 'signatures OK$' "$work/checks")" -ne ${#rpms[@]} ]; then
    echo "Not every .rpm package carries a valid signature"
    exit 1
  fi
fi

# The apt index. The Filename of each package is its path below .../releases/, and the Suite
# is where apt finds the index there.
debs=("$dir"/*.deb)
if [ ${#debs[@]} -gt 0 ]; then
  mkdir -p "$work/apt/download/$tag" "$work/index"
  ln -s "${debs[@]}" "$work/apt/download/$tag/"
  (cd "$work/apt" && apt-ftparchive packages "download/$tag") >"$work/index/Packages"
  (cd "$work/index" && apt-ftparchive \
    -o APT::FTPArchive::Release::Origin="Outlo Mail" \
    -o APT::FTPArchive::Release::Label="Outlo Mail" \
    -o APT::FTPArchive::Release::Suite="latest/download/" \
    -o APT::FTPArchive::Release::Architectures="amd64 arm64" \
    -o APT::FTPArchive::Release::Description="Outlo Mail $tag" \
    release .) >"$work/Release"
  gpg "${gpg_flags[@]}" --local-user "$fingerprint" --digest-algo SHA512 \
    --clearsign --output "$dir/InRelease" "$work/Release"
  gpg --batch --verify "$dir/InRelease"
  cp "$work/index/Packages" "$dir/"
fi
