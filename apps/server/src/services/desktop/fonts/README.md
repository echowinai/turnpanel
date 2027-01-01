These native TrueType files are the Latin normal faces from the server's
@fontsource/instrument-sans and @fontsource/ibm-plex-mono packages (5.3.0).
Alpine Pango ignores their WOFF2 containers. To refresh, run the following
from apps/server after updating the dependencies. Keep the two OFL licenses.

```sh
uv run --no-project --with fonttools --with brotli python - <<'PY'
from fontTools.ttLib.woff2 import decompress
from pathlib import Path
for family,weights in [('instrument-sans',[400,500,600]),('ibm-plex-mono',[400,700])]:
 root=Path('node_modules/@fontsource')/family
 target=Path('src/services/desktop/fonts')
 target.mkdir(exist_ok=True)
 (target/(family+'-LICENSE.txt')).write_bytes((root/'LICENSE').read_bytes())
 for weight in weights:
  name=f'{family}-latin-{weight}-normal'
  decompress(root/'files'/(name+'.woff2'),target/(name+'.ttf'))
PY
```
