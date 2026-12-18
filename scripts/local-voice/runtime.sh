# MLX's Linux wheel ships a single-threaded reference BLAS. Use the system
# OpenBLAS for both conversion and inference, even under the server's clean env.
if [ "$(uname -s)" = Linux ] && [ -d .venv/lib/python3.12/site-packages/mlx_cpu.libs ]; then
  if ! .venv/bin/python -c 'import ctypes; ctypes.CDLL("libopenblas.so.0")' 2>/dev/null; then
    echo "Install OpenBLAS (libopenblas0-pthread on Ubuntu) for local Trelis speech." >&2
    exit 1
  fi
  export LD_PRELOAD=libopenblas.so.0
  export OPENBLAS_NUM_THREADS=4
fi
