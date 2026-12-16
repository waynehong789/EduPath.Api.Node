import sys
from pdf_import import pdf, check, extract

def put(page, text, x=50, y=90):
    page.insert_text((x,y), text, fontsize=18)

# Synthetic arithmetic fixture. 2+2=4, not 5. The second column's 3+2=5, not 4.
stem='1. What is 2 + 2?'
choices='\nA. 4\nB. 5'
full=stem+choices
def sample(kind):
    d=pdf.open()
    p=d.new_page()
    if kind in ('scan','rotate','mixed','blur','overlay'):
        source=pdf.open()
        temp=source.new_page()
        put(temp,choices if kind=='mixed' else full)
        scale=.09 if kind=='blur' else 2
        pic=temp.get_pixmap(matrix=pdf.Matrix(scale,scale))
        p.insert_image(p.rect,pixmap=pic)
        if kind=='overlay':
            p.insert_text((50,90),'1. Wr@ng t$xt\nA. 8\nB. 9',fontsize=18,render_mode=3)
        if kind=='mixed':
            put(p,stem)
        if kind=='rotate':
            p.set_rotation(90)
    elif kind=='groups':
        put(p,'First paragraph.\n'+full)
        put(d.new_page(),'2. What is 3 + 2?'+choices)
        put(d.new_page(),'Passage 2\nSecond paragraph.')
        put(d.new_page(),'Continuation.\n3. What is 2 + 2?'+choices)
        put(d.new_page(),'Answers\n1. A\n2. B\n3. A')
    elif kind=='reading':
        put(p,'First paragraph.')
        put(d.new_page(),'Second paragraph.\n'+full+'\n2. What is 3 + 2?'+choices)
        put(d.new_page(),'Answers\n1. A\n2. B')
    elif kind=='cross':
        put(p,stem)
        put(d.new_page(),choices.strip())
    else:
        put(p,full)
        if kind=='columns':
            put(p,'2. What is 3 + 2?'+choices,330)
        if kind in ('key','duplicate'):
            put(d.new_page(),'Answers\n1. A'+('\n1. B' if kind=='duplicate' else ''))
        if kind=='limit':
            for _ in range(50):
                d.new_page()
    return d.tobytes(encryption=pdf.PDF_ENCRYPT_AES_256,user_pw='test',owner_pw='owner') if kind=='encrypted' else d.tobytes()

if __name__=='__main__':
    if len(sys.argv)>1:
        sys.stdout.buffer.write(sample(sys.argv[1]))
        sys.exit()
    with pdf.open() as doc:
        put(doc.new_page(),'First paragraph.\n'+full)
        put(doc.new_page(),'2. What is 3 + 2?\nA.\nPassage A\nB.\nPassage B')
        put(doc.new_page(),'\n'.join(['Another paragraph for the next group.']*6))
        put(doc.new_page(),'Continuation.\n3. What is 2 + 2?'+choices)
        put(doc.new_page(),'Answers\n1. A\n2. B\n3. A')
        result=extract(doc,1,len(doc),'auto',reading=True)
        assert [q['passageIndex'] for q in result['questions']]==[0,0,1]
        assert result['questions'][1]['options'][-1].strip()=='Passage B'
        assert len(result['groups'])==2
        assert result['groups'][1][0]['text'].startswith('Another paragraph')
        assert result['groups'][1][1]['text']=='Continuation.'
        assert 'Answers' not in str(result['groups'])
    with pdf.open() as doc:
        page=doc.new_page()
        put(page,'1 What is 2 + 2?\na) 4\nb) 5')
        put(page,'2',50,230)
        put(page,'What is 3 + 2?\na) 4\nb) 5',80,230)
        put(page,'60 degrees',300,320)
        questions=extract(doc,1,1,'auto')['questions']
        assert [q['number'] for q in questions]==[1,2]
        assert questions[0]['options']==['4','5']
        assert questions[1]['text']=='What is 3 + 2?'
    for kind in ['text','columns','cross','key','duplicate','scan','rotate','mixed','overlay','blur','encrypted','limit']:
        with pdf.open(stream=sample(kind),filetype='pdf') as doc:
            if kind in ('encrypted','limit'):
                try:
                    check(doc)
                except ValueError:
                    continue
                raise AssertionError(kind)
            check(doc)
            result=extract(doc,1,len(doc),'auto')
            print(kind,[(q['text'],q['options'],q['keys']) for q in result['questions']],result['issues'],flush=True)
            if kind=='blur':
                assert result['issues']
                continue
            assert len(result['questions'])==(2 if kind=='columns' else 1)
            for i,q in enumerate(result['questions']):
                assert q['options']==['4','5']
                assert q['text'].replace(' ','')=='Whatis'+str(2+i)+'+2?'
            if kind=='duplicate':
                assert result['issues'] and len(q['keys'])==2
            if kind=='key':
                assert q['keys']==[[2,0]]
