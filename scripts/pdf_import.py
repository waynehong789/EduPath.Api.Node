"""Isolated, bounded PDF decoder. Only raster images leave the preview path."""
import json, re, sys, os
from difflib import SequenceMatcher
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parents[1]/'.venv/Lib/site-packages'))
# Limit native allocations as well as raster dimensions. The parent sets a deadline.
def memory_limit():
    limit=2*1024**3
    if os.name=='nt':
        import ctypes as c
        kernel=c.WinDLL('kernel32',use_last_error=True)
        kernel.CreateJobObjectW.restype=c.c_void_p
        handle=c.c_void_p(kernel.CreateJobObjectW(None,None))
        # JOBOBJECT_EXTENDED_LIMIT_INFORMATION on 64-bit Windows.
        info=c.create_string_buffer(144)
        c.c_uint32.from_buffer(info,16).value=0x100
        c.c_uint64.from_buffer(info,112).value=limit
        if (c.sizeof(c.c_void_p)!=8 or not handle or
            not kernel.SetInformationJobObject(handle,9,info,len(info)) or
            not kernel.AssignProcessToJobObject(handle,c.c_void_p(-1))):
            raise OSError('Cannot bound decoder memory')
    else:
        import resource
        resource.setrlimit(resource.RLIMIT_AS,(limit,limit))

if __name__=='__main__':
    memory_limit()
import pymupdf as pdf

engine = None
TESSDATA=Path(os.environ.get('PDF_TESSDATA') or Path(__file__).resolve().parents[1]/'.venv')
CACHE_VERSION=2

def check(document):
    if (document.needs_pass or document.is_repaired or not document.is_pdf
            or not 1 <= len(document) <= 50 or document.xref_length() > 40000
            or document.embfile_count() or document.metadata.get('encryption')):
        raise ValueError()
    for i in range(1, document.xref_length()):
        if re.search(r'/(JavaScript|JS|Launch|RichMedia|OpenAction|EmbeddedFile|XFA|SubmitForm)\b', document.xref_object(i)):
            raise ValueError()
    for p in document:
        if not 10 < min(p.rect.width,p.rect.height) or max(p.rect.width,p.rect.height)>4000:
            raise ValueError()
        if sum(im['width']*im['height'] for im in p.get_image_info()) > 40000000:
            raise ValueError()
        p.get_pixmap(matrix=pdf.Matrix(.1,.1),annots=False)

def render(p):
    scale=1700/max(p.rect.width,p.rect.height)
    return p.get_pixmap(matrix=pdf.Matrix(scale,scale),annots=False)

def text_rows(p,textpage=None):
    w,h=p.rect.width,p.rect.height
    rows=[]
    for block in p.get_text('dict',textpage=textpage,flags=pdf.TEXTFLAGS_DICT & ~pdf.TEXT_PRESERVE_IMAGES)['blocks']:
        for line in block.get('lines',[]):
            x,y,r,b=line['bbox']
            # Old OCR overlays have invisible glyphs. Only trust the visible source
            # or the fresh textpage generated directly from rendered pixels.
            s=''.join(span['text'] for span in line['spans']
                      if textpage is not None or span.get('alpha',255)>0).strip()
            if s and '\ufffd' not in s:
                rows.append((x/w,y/h,r/w,b/h,s,1))
    return rows

def scan_rows(p):
    # Bound the longer edge even on oversized pages.
    dpi=min(230,int(3200*72/max(p.rect.width,p.rect.height)))
    tp=p.get_textpage_ocr(full=True,dpi=dpi,language='eng',tessdata=str(TESSDATA))
    rows=text_rows(p,tp)
    alternate=None
    def second_read(x,y):
        nonlocal alternate
        if alternate is None:
            other=p.get_textpage_ocr(full=True,dpi=min(200,dpi),language='eng',tessdata=str(TESSDATA))
            alternate=text_rows(p,other)
        return next((s for left,top,_,_,s,_ in alternate
                     if abs(left-x)<.008 and abs(top-y)<.006),'')
    numbers=[(y,int(m[1])) for x,y,_,_,s,_ in rows
             if x<.22 and (m:=re.match(r'^(\d{1,3})[.,]',s))]
    last_label=None
    for x,y,r,b,s,_ in rows:
        if (x>.95 or r<.04) and len(s)<=3:
            continue
        if y>.7 and .42<x<.55 and s.isdigit() and len(s)<=3 and not any(
                abs(top-y)<.008 and left!=x for left,top,*_ in rows):
            continue
        # A detached choice label is sometimes read as "Cc" or loses its dot.
        if x<.25 and len(s)<=3 and any(
                .015<left-r<.12 and abs(top-y)<.007 for left,top,*_ in rows):
            label=r'(?:[A-H]|Cc)[.,;)]?'
            if re.fullmatch(label,s):
                s=s[0]+'.'
                if last_label and ord(s[0])>ord(last_label)+1:
                    other=second_read(x,y)
                    if re.fullmatch(label,other) and ord(other[0])==ord(last_label)+1:
                        s=other[0]+'.'
            elif re.fullmatch(r'[a-zA-Z]{1,2}[:;,.]',s):
                other=second_read(x,y)
                if re.fullmatch(label,other):
                    s=other[0]+'.'
            if re.fullmatch(r'[A-H]\.',s):
                last_label=s[0]
        # Accept an alternate number only when both neighbours corroborate it.
        for (_,prev),(top,n),(_,following) in zip(numbers,numbers[1:],numbers[2:]):
            if top==y and x<.22 and following==prev+2 and n!=prev+1:
                if re.match(rf'^{prev+1}[.,]',second_read(x,y)):
                    s=re.sub(r'^\d+(?=[.,])',str(prev+1),s)
        if x<.22 and re.match(r'^\d{1,3},\s+[A-Za-z]',s):
            s=s.replace(',','.',1)
        # PyMuPDF does not expose a confidence score for this OCR pass.
        yield (x,y,r,b,s,None)

def lines(p):
    global engine
    p.set_rotation(0)
    rows=text_rows(p)
    images=p.get_image_info()
    if not rows and images and (TESSDATA/'eng.traineddata').is_file() and any(
            span['type']==3 for span in p.get_texttrace()):
        try:
            fresh=list(scan_rows(p))
        except (RuntimeError,ValueError):
            fresh=[]
        rows=fresh
    if not (rows and rows[0][5] is None) and (images or sum(len(t[4]) for t in rows)<10):
        import numpy as np
        from rapidocr_onnxruntime import RapidOCR
        if engine is None:
            engine=RapidOCR(intra_op_num_threads=2,inter_op_num_threads=1)
        pix=render(p)
        img=np.frombuffer(pix.samples,np.uint8).reshape(pix.height,pix.width,3)
        if not rows and img.shape[1]>img.shape[0]:
            img=np.rot90(img)
        H,W=img.shape[:2]
        for box,s,confidence in engine(np.ascontiguousarray(img))[0] or []:
            x,y=np.min(box,axis=0)/[W,H]
            r,b=np.max(box,axis=0)/[W,H]
            if not any(a-.01<(x+r)/2<c+.01 and d-.008<(y+b)/2<e+.008 for a,d,c,e,*_ in rows):
                rows.append((x,y,r,b,s.strip(),float(confidence)))
    double=all(any((t[0]>=.49)==side and re.match(r'(?:Q\s*)?\d+[.)]',t[4]) for t in rows) for side in (True,False))
    return sorted(rows,key=lambda t:(double and t[0]>=.49,round(t[1],2),t[0]))

def repeated_scan(previous,rows):
    """Only collapse consecutive scans with matching numbered question blocks."""
    def numbers(lines):
        return [m[1] for *_,s,c in lines if (m:=re.match(r'^(\d{1,3})[.)]',s))]
    if not previous or not rows or rows[0][5] is not None:
        return False
    ids=numbers(rows)
    if len(ids)<2 or ids!=numbers(previous):
        return False
    a,b=(' '.join(t[4] for t in block) for block in (previous,rows))
    return 300<=min(len(a),len(b)) and max(len(a),len(b))<=4000 and (
        SequenceMatcher(None,a,b,autojunk=False).ratio()>.99)

def question_start(s,x,y,rows):
    explicit=re.match(r'^(?:Q\s*)?(\d{1,4})[.)]\s*(.*)',s)
    if explicit:
        return explicit
    # Unpunctuated numbers in diagrams and calculations are not headings.
    if x>.18:
        return None
    heading=re.fullmatch(r'([1-9]\d{0,2})\s+([A-Za-z].{3,})',s)
    if heading:
        return heading
    number=re.fullmatch(r'([1-9]\d{0,2})()',s)
    if number and any(x<left<x+.10 and abs(top-y)<.012 and re.match(r'[A-Za-z].{3,}',text)
                      for left,top,_,_,text,_ in rows):
        return number
    return None

def extract(doc,start,end,mode,cache=None,reading=False):
    # Rebuild cross-page relationships each time. Retry OCR only for failed/uncertain pages.
    saved={}
    if cache and cache.is_file():
        try:
            data=json.loads(cache.read_text())
            if isinstance(data,dict) and data.get('version')==CACHE_VERSION and isinstance(data.get('pages'),dict):
                saved=data['pages']
        except (OSError,ValueError):
            pass
    questions,keys,issues=[],{},[]
    groups=[{}]
    collecting=True
    section=''
    current=None
    answers=False
    previous=[]
    for page in range(start,end+1):
        try:
            rows=saved.get(str(page)) or lines(doc[page-1])
        except Exception:
            rows=[]
        if repeated_scan(previous,rows):
            issues.append(f'p.{page}: possible duplicate of p.{page-1} skipped. Compare both originals for differences.')
            continue
        previous=rows
        if rows and rows[0][5] is None:
            issues.append(f'p.{page}: replaced hidden text with local OCR. Verify wording and numbers.')
        if current and len(current['options'])>=2 and not answers:
            prefix=[]
            for x,y,_,_,s,_ in rows:
                if y<.02 or y>.97:
                    continue
                if question_start(s,x,y,rows) or re.match(r'^(?:[A-H][.)]|answers?\b|solutions?\b)',s,re.I):
                    break
                prefix.append(s)
            if reading and sum(map(len,prefix))>=160:
                groups.append({})
                collecting=True
                current=None
                issues.append(f'p.{page}: check the start of passage {len(groups)}.')
            elif not reading and sum(map(len,prefix))>500 and rows[0][5] is None:
                current=None
                issues.append(f'p.{page}: possible additional passage. Check and add it manually.')
        used=False
        for x,y,r,b,s,confidence in rows:
            if re.fullmatch(r'Page \d+( of \d+)?',s,re.I) or y<.02 or y>.97:
                continue
            if confidence is not None and confidence<.9:
                issues.append(f'p.{page}: low OCR confidence')
            if re.match(r'^(?:answer|solution|correct answer)\s*[:=]',s,re.I):
                issues.append(f'p.{page}: inline solution omitted')
                collecting=False
                current=None
                continue
            if re.fullmatch(r'(answers?|answer key|solutions?)\s*:?',s,re.I):
                answers=True
                collecting=False
                current=None
                continue
            if re.fullmatch(r'(section|part)\s+\w+',s,re.I):
                section=s.split()[-1].upper()
                current=None
                continue
            if answers or re.fullmatch(r'\d+[.)]\s*[A-H]',s):
                for n,a in re.findall(r'(\d+)[.)]\s*([A-H])\b',s):
                    used=True
                    if mode!='none':
                        keys.setdefault((section,int(n)),[]).append([page,ord(a)-65])
                continue
            if (reading and not collecting and (not current or len(current['options'])>=2)
                    and re.match(r'^(?:reading\s+)?(?:passage|text|extract)\s+(?:\d+|[A-Z])(?:\s*[:.-]\s*.+|$)',s,re.I)
                    and not (current and current['options'] and not current['options'][-1].strip())):
                groups.append({})
                current=None
                collecting=True
                issues.append(f'p.{page}: check the start of passage {len(groups)}.')
            match=question_start(s,x,y,rows)
            if match:
                collecting=False
                n=int(match[1])
                current=dict(number=n,section=section,page=page,text='',options=[],boxes=[],passageIndex=len(groups)-1)
                questions.append(current)
                s=match[2]
            if current is None:
                if collecting:
                    groups[-1].setdefault(page,[]).append(s)
                    if reading:
                        used=True
                        continue
                issues.append(f'p.{page}: unmatched text, check original')
                continue
            used=True
            current['boxes'].append([page,*[round(float(v),4) for v in (x,y,r,b)]])
            for part in re.split(r'(?<!\S)(?=[A-H][.)]|[a-h]\))',s):
                if not part.strip():
                    continue
                opt=re.match(r'^([A-H][.)]|[a-h]\))\s*(.*)',part)
                opts=current['options']
                if opt:
                    if ord(opt[1][0].upper())-65!=len(opts):
                        issues.append(f'p.{page}: check option order')
                    opts.append(opt[2])
                elif opts:
                    opts[-1]+='\n'+part
                else:
                    current['text']=(current['text']+'\n'+part).strip()
        if used and all(row[5] is not None and row[5]>=.9 for row in rows):
            saved[str(page)]=rows
        if not used:
            issues.append(f'p.{page}: no recognised question or answer')
    if cache and Path(doc.name).exists():
        encoded=json.dumps(dict(version=CACHE_VERSION,pages=saved))
        if len(encoded)<8000000:
            cache.write_text(encoded)
    last={}
    for q in questions:
        section,n,page=q['section'],q['number'],q['page']
        if n!=last.get(section,0)+1:
            issues.append(f'p.{page}: check numbering {section} {n}')
        last[section]=n
        q['keys']=keys.pop((section,n),[])
        if len(q['keys'])>1 or (mode=='yes' and not q['keys']):
            issues.append(f'p.{page}: duplicate or missing answer {section} {n}')
        if not q['text'] or not 2<=len(q['options'])<=8 or not all(q['options']):
            issues.append(f'p.{page}: incomplete question {n}')
    for k,v in keys.items():
        issues.append(f'p.{v[0][0]}: unmatched answer {k[0]} {k[1]}')
    passages=[[dict(label='',text='\n'.join(lines)) for lines in group.values()] for group in groups]
    return dict(questions=questions,passages=passages[0],groups=passages,issues=list(dict.fromkeys(issues)))

if __name__=='__main__':
    with pdf.open(sys.argv[1],filetype='pdf') as doc:
        cmd=sys.argv[2]
        if cmd=='check':
            check(doc)
            print(len(doc))
        elif cmd=='preview':
            sys.stdout.buffer.write(render(doc[int(sys.argv[3])-1]).tobytes('png'))
        else:
            print(json.dumps(extract(doc,int(sys.argv[3]),int(sys.argv[4]),sys.argv[5],Path(sys.argv[1]+'.pages'),
                                     reading=sys.argv[6:]==['reading'])))
