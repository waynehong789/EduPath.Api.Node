"""Isolated, bounded PDF decoder. Only raster images leave the preview path."""
import json, re, sys, os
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

def lines(p):
    global engine
    p.set_rotation(0)
    w,h=p.rect.width,p.rect.height
    rows=[]
    for block in p.get_text('dict',flags=pdf.TEXTFLAGS_DICT & ~pdf.TEXT_PRESERVE_IMAGES)['blocks']:
        for line in block.get('lines',[]):
            x,y,r,b=line['bbox']
            s=''.join(span['text'] for span in line['spans']).strip()
            if s and '\ufffd' not in s:
                rows.append((x/w,y/h,r/w,b/h,s,1))
    if p.get_image_info() or sum(len(t[4]) for t in rows)<10:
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

def extract(doc,start,end,mode,cache=None):
    # Rebuild cross-page relationships each time. Retry OCR only for failed/uncertain pages.
    saved={}
    if cache and cache.is_file():
        try:
            saved=json.loads(cache.read_text())
        except (OSError,ValueError):
            pass
    questions,keys,issues=[],{},[]
    leading={}
    section=''
    current=None
    answers=False
    for page in range(start,end+1):
        try:
            rows=saved.get(str(page)) or lines(doc[page-1])
        except Exception:
            rows=[]
        used=False
        for x,y,r,b,s,confidence in rows:
            if re.fullmatch(r'Page \d+( of \d+)?',s,re.I) or y<.02 or y>.97:
                continue
            if confidence<.9:
                issues.append(f'p.{page}: low OCR confidence')
            if re.match(r'^(?:answer|solution|correct answer)\s*[:=]',s,re.I):
                issues.append(f'p.{page}: inline solution omitted')
                current=None
                continue
            if re.fullmatch(r'(answers?|answer key|solutions?)\s*:?',s,re.I):
                answers=True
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
            match=re.match(r'^(?:Q\s*)?(\d{1,4})[.)]\s*(.*)',s)
            if match:
                n=int(match[1])
                current=dict(number=n,section=section,page=page,text='',options=[],boxes=[])
                questions.append(current)
                s=match[2]
            if current is None:
                if not questions:
                    leading.setdefault(page,[]).append(s)
                issues.append(f'p.{page}: unmatched text, check original')
                continue
            used=True
            current['boxes'].append([page,*[round(float(v),4) for v in (x,y,r,b)]])
            for part in re.split(r'(?<!\S)(?=[A-H][.)])',s):
                if not part.strip():
                    continue
                opt=re.match(r'^([A-H])[.)]\s*(.*)',part)
                opts=current['options']
                if opt:
                    if ord(opt[1])-65!=len(opts):
                        issues.append(f'p.{page}: check option order')
                    opts.append(opt[2])
                elif opts:
                    opts[-1]+='\n'+part
                else:
                    current['text']=(current['text']+'\n'+part).strip()
        if used and all(row[5]>=.9 for row in rows):
            saved[str(page)]=rows
        if not used:
            issues.append(f'p.{page}: no recognised question or answer')
    if cache and Path(doc.name).exists():
        encoded=json.dumps(saved)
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
    return dict(questions=questions,passages=[dict(label='',text='\n'.join(lines)) for lines in leading.values()],issues=list(dict.fromkeys(issues)))

if __name__=='__main__':
    with pdf.open(sys.argv[1],filetype='pdf') as doc:
        cmd=sys.argv[2]
        if cmd=='check':
            check(doc)
            print(len(doc))
        elif cmd=='preview':
            sys.stdout.buffer.write(render(doc[int(sys.argv[3])-1]).tobytes('png'))
        else:
            print(json.dumps(extract(doc,int(sys.argv[3]),int(sys.argv[4]),sys.argv[5],Path(sys.argv[1]+'.pages'))))
