# Shared by setup and run. Soprano, Silero and Nano use CPU wheels.
check_platform() {
  case "$1-$2" in
    Darwin-arm64)
      if [ "${3%%.*}" -ge 14 ]; then return; fi
      echo "Local voice requires macOS 14 or later." >&2 ;;
    Linux-x86_64|Linux-aarch64)
      minimum=28
      if [ "$4" = trelis ]; then minimum=35; fi
      case "$3" in
        "glibc 2."*) if [ "${3##*.}" -ge "$minimum" ]; then return; fi ;;
      esac
      echo "Local voice ($4) requires glibc 2.$minimum or later." >&2 ;;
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
  check_platform "$(uname -s)" "$(uname -m)" "$version" "$1"
}

check_backend() {
  for dist in "$1"/mlx_cpu-*.dist-info "$1"/mlx_cuda_12-*.dist-info "$1"/mlx_cuda_13-*.dist-info; do
    [ -d "$dist" ] || continue
    case "${dist##*/}" in
      mlx_cpu-*) installed=cpu ;;
      mlx_cuda_12-*) installed=cuda12 ;;
      mlx_cuda_13-*) installed=cuda13 ;;
    esac
    if [ "$installed" != "$2" ]; then
      echo "MLX $installed already installed. Use a fresh local-voice directory for $2." >&2
      return 1
    fi
  done
}
