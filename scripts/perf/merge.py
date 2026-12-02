# Build a "big chapters" variant of an EPUB: merge consecutive chapter files into ~TARGET-byte sections,
# the shape Calibre conversions and single-file EPUBs have.
import sys, zipfile, re, posixpath
src, dst, target = sys.argv[1], sys.argv[2], int(sys.argv[3])
zin = zipfile.ZipFile(src)
names = zin.namelist()
opf_name = [n for n in names if n.endswith('.opf')][0]
opf = zin.read(opf_name).decode()
base = posixpath.dirname(opf_name)
items = dict(re.findall(r'<item\b[^>]*?href="([^"]+)"[^>]*?id="([^"]+)"', opf))
items.update({h: i for i, h in re.findall(r'<item\b[^>]*?id="([^"]+)"[^>]*?href="([^"]+)"', opf)})
id2href = {v: k for k, v in items.items()}
spine = re.findall(r'<itemref\b[^>]*?idref="([^"]+)"', opf)
chap = [i for i in spine if re.search(r'chapter-\d+', id2href[i])]
data = {n: zin.read(n) for n in names}
groups, cur, size = [], [], 0
for i in chap:
    n = posixpath.join(base, id2href[i]); cur.append(i); size += len(data[n])
    if size >= target: groups.append(cur); cur, size = [], 0
if cur: groups.append(cur)
moved = {}
for g in groups:
    head = posixpath.join(base, id2href[g[0]])
    html = data[head].decode()
    extra = []
    for i in g[1:]:
        n = posixpath.join(base, id2href[i])
        body = re.search(r'<body[^>]*>(.*)</body>', data[n].decode(), re.S).group(1)
        extra.append(body); moved[id2href[i]] = id2href[g[0]]
        del data[n]
        opf = re.sub(r'\s*<item\b[^>]*?id="%s"[^>]*/>' % re.escape(i), '', opf)
        opf = re.sub(r'\s*<itemref\b[^>]*?idref="%s"[^>]*/>' % re.escape(i), '', opf)
    data[head] = html.replace('</body>', ''.join(extra) + '</body>').encode()
data[opf_name] = opf.encode()
for n in list(data):
    if n.endswith(('toc.xhtml', '.ncx')):
        t = data[n].decode()
        for old, new in moved.items():
            ob, nb = posixpath.basename(old), posixpath.basename(new)
            sec = re.sub(r'\.xhtml$', '', ob)
            t = t.replace('%s"' % ob, '%s#%s"' % (nb, sec))
        data[n] = t.encode()
zout = zipfile.ZipFile(dst, 'w')
zout.writestr(zipfile.ZipInfo('mimetype'), data.pop('mimetype'), zipfile.ZIP_STORED)
for n, b in data.items(): zout.writestr(n, b, zipfile.ZIP_DEFLATED)
zout.close()
print('groups', [len(g) for g in groups], 'sizes', [len(data[posixpath.join(base, id2href[g[0]])]) for g in groups])
