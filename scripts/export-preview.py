from pathlib import Path
import base64

root = Path(__file__).resolve().parents[1]
css = (root / 'site/public/style.css').read_text()
font = base64.b64encode((root / 'site/public/assets/barlow.ttf').read_bytes()).decode()
css = css.replace('./assets/barlow.ttf', 'data:font/ttf;base64,' + font)
art = 'data:image/svg+xml;base64,' + base64.b64encode((root / 'site/public/assets/warrior.svg').read_bytes()).decode()
js = (root / 'site/public/app.js').read_text().split('\n', 1)[1]
js = 'const warriorArt=' + repr(art) + ';\n' + js

def html(styles):
    return '<!doctype html><html lang="zh-CN"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>RONIN UI</title><style>' + styles + '</style></head><body><div id="app"></div><script>' + js + '</script></body></html>'

(root / 'site/public/index.html').write_text(html(css))
# Chat renderer keeps the surrounding canvas transparent and avoids viewport height loops.
review = css.replace('100vh', '900px').replace('90vh', '780px')
review += '\nhtml,body{background:transparent!important}.shell{background:#111110;border-radius:12px;overflow:hidden;min-height:0}.sidebar{height:900px}.bottom-nav{position:sticky}.main{padding-bottom:28px}\n'
(root / 'artifacts').mkdir(exist_ok=True)
(root / 'artifacts/ui-preview.html').write_text(html(review))
print('Exported standalone prototype and inline review.')
