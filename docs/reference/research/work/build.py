from pathlib import Path
import json, re, html, zipfile
from xml.sax.saxutils import escape
from docx import Document
from docx.shared import Inches, Pt
from docx.oxml import OxmlElement
from docx.oxml.ns import qn
from docx.opc.constants import RELATIONSHIP_TYPE as RT
from reportlab.platypus import SimpleDocTemplate, Paragraph, Spacer, PageBreak
from reportlab.lib.styles import ParagraphStyle
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.ttfonts import TTFont
from pypdf import PdfReader

ROOT=Path(__file__).resolve().parent.parent
OUT=ROOT/'outputs'; OUT.mkdir(exist_ok=True)
sources=[
('S01','OpusClip product overview','https://www.opus.pro/','Product capability descriptions; company-reported audience figures are not audited.'),
('S02','Help-center documentation index','https://help.opus.pro/llms.txt','Discovery map; includes Classic, current web, API, mobile, Agent Opus and Labs. Index-only entries are not validated behavior.'),
('S03','ClipAnything','https://www.opus.pro/clipanything','Multimodal prompt-based clipping and highlight assembly.'),
('S04','What changed in OpusClip 4.0','https://help.opus.pro/docs/article/what-changed-in-opusclip-4-0','Recipe-first submission and Brand Kit terminology.'),
('S05','AI video editor and Producer','https://www.opus.pro/ai-video-editor','Public editing interaction descriptions; no authenticated session tested.'),
('S06','Pricing','https://www.opus.pro/pricing','Snapshot on 2 December 2026; dynamic offers and plan gates may change.'),
('S07','How credits work','https://help.opus.pro/docs/article/how-are-credits-consumed.md','Rounding, expiry, workspace credits, and X posting charges.'),
('S08','API limitations','https://help.opus.pro/api-reference/limitation.md','Plan-specific limits; takes precedence over less-specific GitHub summary for this report.'),
('S09','Public Opus API reference','https://github.com/opus-pro/opus-skills/blob/main/skills/opusclip/references/api-reference.md','Public endpoint taxonomy. No request was sent using an API key.'),
('S10','Subject tracking','https://help.opus.pro/docs/article/subject-tracking.md','Automatic speaker and manual object tracking behavior.'),
('S11','Product changelog','https://opusclip.canny.io/changelog','Recent features and workflow changes; marketing announcements are not benchmark results.'),
('S12','Virality score','https://help.opus.pro/docs/article/virality-score.md','Score range and qualitative factors; no weights or calibration disclosed.'),
('S13','Export to XML','https://www.opus.pro/export-to-xml','Advertised Premiere/Resolve export and package contents.'),
('S14','Supported languages','https://help.opus.pro/docs/article/video-languages-supported.md','Current list and beta labels. No definitive inference about every Hindi-capable surface.'),
('S15','AI B-roll','https://www.opus.pro/ai-b-roll','Stock and generated overlay editing; provider-license caveat.'),
('S16','faster-whisper transcription implementation','https://github.com/SYSTRAN/faster-whisper/blob/master/faster_whisper/transcribe.py','Candidate ASR implementation with word timing; not an identified Opus dependency.'),
('S17','WhisperX README','https://github.com/m-bain/whisperX/blob/main/README.md','Candidate alignment and diarization stack; check model licenses and language coverage.'),
('S18','PySceneDetect reference','https://www.scenedetect.com/docs/latest/','Shot-boundary detection for a proposed pipeline.'),
('S19','Temporal workflow execution','https://docs.temporal.io/workflow-execution','Candidate durable workflow orchestration.'),
('S20','MediaPipe Face Detector','https://developers.google.com/edge/mediapipe/solutions/vision/face_detector','Face detection capability, not speaker identity or full tracking.'),
('S21','FFmpeg filters','https://www.ffmpeg.org/ffmpeg-filters.html','Candidate rendering and audio processing primitives.'),
('S22','Opus video-editing API product page','https://www.opus.pro/tools/video-editing-api','Named editing operations and transcript/export distinction; landing page is not an executable contract.'),
('S23','YouTube videos.insert','https://developers.google.com/youtube/data/reference/rest/v3/videos/insert','Official upload API; recheck quotas and permissions at implementation.'),
('S24','Instagram content publishing','https://developers.facebook.com/documentation/instagram-platform/content-publishing','Official account/media publishing requirements.'),
('S25','TikTok direct posting','https://developers.tiktok.com/docs/en/content-posting-api-get-started','Official authorization and audit requirements.'),
('S26','Stripe webhooks','https://docs.stripe.com/webhooks','Signature verification and retry/duplicate handling.'),
('S27','Video length supported','https://help.opus.pro/docs/article/video-length.md','Public duration limit; distinct from proposed first-release limits.'),
('S28','quso.ai overview','https://quso.ai/about-us','Direct competitive overlap; self-reported adoption is not market-share evidence.')]
lookup={a:(b,c,d) for a,b,c,d in sources}
text=(ROOT/'work/blueprint.txt').read_text(encoding='utf8')
sections=[x.strip() for x in text.split('\n---\n')]
for batch in range(4):
    part=sources[batch*7:(batch+1)*7]
    sections.append('# Evidence register '+str(batch+1)+' of 4\nAll sources accessed 2 December 2026. Public descriptions were read; performance claims were not independently tested.\n\n'+'\n\n'.join(f'{sid}. {name}\n{url}\n{note}' for sid,name,url,note in part))

pdfmetrics.registerFont(TTFont('TNR','C:/Windows/Fonts/times.ttf'))
pdfmetrics.registerFont(TTFont('TNR-Bold','C:/Windows/Fonts/timesbd.ttf'))
pdfmetrics.registerFontFamily('TNR',normal='TNR',bold='TNR-Bold',italic='TNR',boldItalic='TNR-Bold')
body=ParagraphStyle('Body',fontName='TNR',fontSize=12,leading=14.2,spaceAfter=8)
heading=ParagraphStyle('Heading',fontName='TNR-Bold',fontSize=16,leading=19,spaceAfter=14,keepWithNext=True)
small=ParagraphStyle('Small',fontName='TNR',fontSize=10,leading=12,spaceAfter=8,splitLongWords=True)

def markup(s):
    t=escape(s).replace('\n','<br/>')
    for sid,(_,url,_) in lookup.items():
        t=t.replace('['+sid+']',f'<link href="{escape(url)}" color="#174a72">[{sid}]</link>')
    # Link ranges and grouped citations token-by-token without adding factual text.
    t=re.sub(r'(?<![A-Za-z0-9])S(\d{2})(?=[,\-\]])',lambda m:f'<link href="{escape(lookup["S"+m.group(1)][1])}" color="#174a72">S{m.group(1)}</link>' if 'href=' not in t[max(0,m.start()-12):m.start()] else m.group(0),t) if '<link' not in t else t
    return t

story=[]; doc=Document(); sec=doc.sections[0]
sec.page_width=Inches(8.5);sec.page_height=Inches(11)
sec.top_margin=sec.bottom_margin=sec.left_margin=sec.right_margin=Inches(1)
for name in ['Normal','Title','Heading 1','Heading 2']:
    st=doc.styles[name];st.font.name='Times New Roman';st.font.size=Pt(12 if name=='Normal' else 16)
    st.font.color.rgb=__import__('docx').shared.RGBColor(0,0,0)
    st.paragraph_format.space_after=Pt(6);st.paragraph_format.line_spacing=1.1
    for fonts in st.element.xpath('.//w:rFonts'):
        for attr in ['asciiTheme','hAnsiTheme','eastAsiaTheme','cstheme']:
            fonts.attrib.pop(qn('w:'+attr),None)
footer=sec.footer.paragraphs[0];footer.alignment=1
run=footer.add_run(); fld=OxmlElement('w:fldSimple');fld.set(qn('w:instr'),'PAGE');run._r.addnext(fld)

def link(p,label,url):
    h=OxmlElement('w:hyperlink');h.set(qn('r:id'),p.part.relate_to(url,RT.HYPERLINK,is_external=True))
    r=OxmlElement('w:r');pr=OxmlElement('w:rPr');c=OxmlElement('w:color');c.set(qn('w:val'),'174A72');pr.append(c);r.append(pr)
    t=OxmlElement('w:t');t.text=label;r.append(t);h.append(r);p._p.append(h)

htmlparts=[]
for i,section in enumerate(sections):
    if i:story.append(PageBreak());doc.add_page_break()
    lines=section.split('\n');title=lines[0][2:]; paragraphs='\n'.join(lines[1:]).strip().split('\n\n')
    story.append(Paragraph(escape(title),heading));doc.add_heading(title,level=1)
    htmlparts.append(f'<section id="s{i}"><h1>{html.escape(title)}</h1>')
    for para in paragraphs:
        if i>=25:
            chunks=para.split('\n')
            if len(chunks)>=3:
                sidname,url,note=chunks[0],chunks[1],chunks[2]
                story.append(Paragraph(f'<b>{escape(sidname)}</b><br/><link href="{escape(url)}" color="#174a72">Open source</link><br/>{escape(note)}',body))
                p=doc.add_paragraph();p.add_run(sidname+'\n').bold=True;link(p,'Open source',url);p.add_run('\n'+note)
                htmlparts.append(f'<p><b>{html.escape(sidname)}</b><br/><a href="{html.escape(url)}">Open source</a><br/>{html.escape(note)}</p>')
                continue
        story.append(Paragraph(markup(para),body))
        p=doc.add_paragraph()
        for tok in re.split(r'(\[S\d{2}\])',para):
            if re.fullmatch(r'\[S\d{2}\]',tok):link(p,tok,lookup[tok[1:-1]][1])
            else:p.add_run(tok)
        hp=html.escape(para).replace('\n','<br/>')
        for sid,(_,url,_) in lookup.items():hp=hp.replace('['+sid+']',f'<a href="{url}">[{sid}]</a>')
        htmlparts.append('<p>'+hp+'</p>')
    htmlparts.append('</section>')

def footer_pdf(c,d):
    c.setFont('TNR',9);c.setFillColorRGB(.3,.3,.3)
    c.drawString(72,36,'OpusClip implementation blueprint - 2 December 2026')
    c.drawRightString(540,36,str(d.page))
pdf=OUT/'OpusClip-Implementation-Blueprint.pdf'
SimpleDocTemplate(str(pdf),pagesize=(612,792),rightMargin=72,leftMargin=72,topMargin=60,bottomMargin=60,title='OpusClip implementation blueprint',author='Research and engineering specification').build(story,onFirstPage=footer_pdf,onLaterPages=footer_pdf)
doc.save(OUT/'OpusClip-Implementation-Blueprint.docx')
nav=''.join(f'<li><a href="#s{i}">{html.escape(s.splitlines()[0][2:])}</a></li>' for i,s in enumerate(sections))
(OUT/'OpusClip-Implementation-Blueprint.html').write_text('<!doctype html><html lang="en"><meta charset="utf-8"><title>OpusClip implementation blueprint</title><style>body{max-width:900px;margin:40px auto;padding:0 24px;font:18px/1.55 Georgia,serif;color:#15212c}nav{font:15px/1.5 system-ui}section{margin:64px 0}h1{font-size:27px;line-height:1.2}a{color:#174a72}@media print{nav{display:none}section{break-before:page}body{font-size:12pt}}</style><nav><h2>Contents</h2><ol>'+nav+'</ol></nav>'+''.join(htmlparts)+'</html>',encoding='utf8')

reader=PdfReader(pdf)
print(json.dumps({'pages':len(reader.pages),'words':len(text.split()),'sections':len(sections),'sources':len(sources),'chars_by_page':[len(p.extract_text()) for p in reader.pages]}))
