#!/bin/sh
# Called as root for both fresh images and template refreshes, after removing any old tree.
set -eu
source_dir=$1
target=$2
test -s "$source_dir/src/index.ts"
cp -R "$source_dir" "$target"
# The build share can expose owner-only modes. A content comparison as root misses this.
find "$target" -type d -exec chmod 0755 {} +
find "$target" -type f -exec chmod 0644 {} +
diff -r "$source_dir" "$target"
