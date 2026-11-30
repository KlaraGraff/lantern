import sys, random, glob
from PIL import Image, ImageDraw, ImageFont, ImageFilter
W,H=1206,2622
out=sys.argv[1]
def font(sz, serif=False):
    pats=(['/System/Library/Fonts/Supplemental/Georgia.ttf','/System/Library/Fonts/Supplemental/Times New Roman.ttf'] if serif else [])+['/System/Library/Fonts/Helvetica.ttc','/System/Library/Fonts/SFNS.ttf','/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf']
    for p in pats:
        try: return ImageFont.truetype(p, sz)
        except Exception: pass
    return ImageFont.load_default()
random.seed(7)
for dark in (0,1):
    paper=(21,19,17) if dark else (245,241,232); ink=(230,223,210) if dark else (38,33,27)
    # shelf: 3-col grid of covers with titles
    im=Image.new('RGB',(W,H),paper); d=ImageDraw.Draw(im)
    hues=[(180,60,40),(30,60,110),(240,200,80),(20,20,24),(90,140,90),(230,230,225),(120,40,90),(200,120,60),(40,110,140),(250,240,200),(60,40,30),(160,170,190)]
    cw,ch,gx=330,495,48; x0=(W-3*cw-2*gx)//2; f=font(40); i=0
    for row in range(5):
        for col in range(3):
            x=x0+col*(cw+gx); y=60+row*(ch+130); c=hues[i%len(hues)]; i+=1
            d.rounded_rectangle([x,y,x+cw,y+ch],14,fill=c)
            d.text((x+24,y+40),"THE\nNOVEL",fill=(255,255,255) if sum(c)<380 else (20,20,20),font=font(52,True))
            d.text((x,y+ch+18),"A Title Here",fill=ink,font=f)
    im.save(f'{out}/shelf{"-dark" if dark else ""}.png')
    # text page
    im=Image.new('RGB',(W,H),paper); d=ImageDraw.Draw(im); f=font(54,True)
    words="It is a truth universally acknowledged, that a single man in possession of a good fortune, must be in want of a wife. However little known the feelings or views".split()
    y=80
    while y<H:
        line=' '.join(random.choice(words) for _ in range(6)); d.text((72,y),line,fill=ink,font=f); y+=92
    im.save(f'{out}/text{"-dark" if dark else ""}.png')
# photo: colourful blobs
im=Image.new('RGB',(W,H),(250,250,250)); d=ImageDraw.Draw(im)
for _ in range(40):
    x,y=random.randint(-200,W),random.randint(0,H); r=random.randint(120,420)
    d.ellipse([x,y,x+r,y+r],fill=tuple(random.randint(0,255) for _ in range(3)))
im=im.filter(ImageFilter.GaussianBlur(6)); im.save(f'{out}/photo.png')
