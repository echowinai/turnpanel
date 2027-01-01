# Shared by setup and run. Parakeet requires Metal on Mac and CPU on Linux.
check_platform() {
  case "$1-$2" in
    Darwin-arm64)
      if [ "${3%%.*}" -ge 14 ]; then return; fi
      echo "Local voice requires macOS 14 or later." >&2 ;;
    Linux-x86_64|Linux-aarch64)
      case "$3" in
        "glibc 2."*) if [ "${3##*.}" -ge 28 ]; then return; fi ;;
      esac
      echo "Local voice requires glibc 2.28 or later." >&2 ;;
    *) echo "Local voice requires Apple Silicon or Linux x86-64/ARM64." >&2 ;;
  esac
  return 1
}

host_platform() {
  case "$(uname -s)" in
    Darwin) version=$(sw_vers -productVersion) ;;
    Linux) version=$(getconf GNU_LIBC_VERSION 2>/dev/null || true) ;;
    *) version=unknown ;;
  esac
  check_platform "$(uname -s)" "$(uname -m)" "$version"
}
