/* Actual PDF annotation diff functions; mock pdfjs pages, no real document writes. */
const fs=require('node:fs'),vm=require('node:vm'),assert=require('node:assert/strict');
const src=fs.readFileSync(__dirname+'/pdf.js','utf8');const els={'pd-diff-list':{innerHTML:''},'pd-diff-n':{textContent:''}};
const ctx=vm.createContext({console,window:{addEventListener(){},getSelection:()=>null},localStorage:{getItem:()=>null},document:{addEventListener(){},getElementById:id=>els[id]||null},escapeHtml:s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])),setTimeout,clearTimeout});vm.runInContext(src,ctx);
const run=s=>vm.runInContext(s,ctx),a=(note='original')=>({page:1,rects:[{x:.1,y:.2,w:.2,h:.05}],note,author:'张三'});let n=0;
(async()=>{
 ctx.old=[a()];ctx.newer=[a(),a('added')];let d=run('pdAnnotationChanges(old,newer)');assert.equal(d.added.length,1);assert.equal(d.deleted.length,0);n++;
 ctx.newer=[];d=run('pdAnnotationChanges(old,newer)');assert.equal(d.deleted.length,1);assert.equal(d.added.length,0);n++;
 ctx.newer=[a('changed')];d=run('pdAnnotationChanges(old,newer)');assert.equal(d.deleted.length,0);assert.equal(d.added.length,0);assert.equal(d.modified.length,1);n++;
 ctx.newer=[{...a(),id:'different',time:'later'}];d=run('pdAnnotationChanges(old,newer)');assert.equal(d.deleted.length+d.added.length,0);n++;
 ctx.old=[a(),a()];ctx.newer=[a()];d=run('pdAnnotationChanges(old,newer)');assert.equal(d.deleted.length,1);n++;
 const native=(note,rect=[10,20,30,25])=>({subtype:'Highlight',rect,contentsObj:{str:note},titleObj:{str:'张三'}});
 const doc=items=>({numPages:1,getPage:async()=>({getViewport:()=>({width:100,height:100,convertToViewportRectangle:r=>r}),getAnnotations:async()=>items})});
 ctx.doc=doc([native('one'),native('two')]);const ann=await run('pdComparisonAnnots(doc)');assert.equal(ann.length,2);assert.equal(ann[0].rects[0].x,.1);n++;
 ctx.drop=[run('pdFileAnnotKey(1,"Highlight",[10,20,30,25])')];const filtered=await run('pdComparisonAnnots(doc,{drop})');assert.equal(filtered.length,0);n++;
 ctx.doc=doc([native('original')]);ctx.system=[a()];assert.equal((await run('pdComparisonAnnots(doc,{system})')).length,1);n++;
 ctx.doc={numPages:1,getPage:async()=>({getViewport:()=>({}),getAnnotations:async()=>{throw Error('annotations unreadable')}})};await assert.rejects(run('pdComparisonAnnots(doc)'),/unreadable/);n++;
 ctx.diff={added:[{...a('<img src=x>'),time:'2026-12-18'}],deleted:[a('old')]};run('PDFV.kind="pdf";PDFV.diff=[];PDFV.annotationDiff=diff;pdRenderDiff()');assert.ok(els['pd-diff-list'].innerHTML.includes('新增批注（1）'));assert.ok(els['pd-diff-list'].innerHTML.includes('删除批注（1）'));assert.ok(!els['pd-diff-list'].innerHTML.includes('<img'));assert.ok(els['pd-diff-n'].textContent.includes('2 条批注'));assert.ok(!els['pd-diff-list'].innerHTML.includes('不参与'));n++;
 ctx.jumped=0;ctx.jump=p=>ctx.jumped=p;run('pdJumpCmpPage=jump;pdJumpAnnotationDiff("added",0)');assert.equal(ctx.jumped,1);n++;
 assert.ok(!src.includes('id="pd-save-parent"'));assert.ok(!src.includes('id="pd-b-save"'));assert.ok(!src.includes('id="pd-name"'));assert.ok(!src.includes('id="pd-fname"'));assert.ok(src.includes('pdComparisonAnnots(a,{system:PDFV.annots.filter'));assert.ok(src.includes('pdDrawCmpAnnotChanges()'));n++;
 ctx.diff.modified=[{before:a('before-mod'),after:a('after-mod')}];run('PDFV.annotationDiff=diff;pdDiffFilter("add")');let html=els['pd-diff-list'].innerHTML;assert.ok(html.includes('新增批注（1）'));assert.ok(!html.includes('删除批注（1）'));assert.ok(!html.includes('before-mod'));assert.ok(html.includes('aria-selected="true"'));n++;
 run('pdDiffFilter("del")');html=els['pd-diff-list'].innerHTML;assert.ok(html.includes('删除批注（1）'));assert.ok(!html.includes('新增批注（1）'));n++;
 run('pdDiffFilter("mod")');html=els['pd-diff-list'].innerHTML;assert.ok(html.includes('before-mod'));assert.ok(html.includes('after-mod'));assert.ok(!html.includes('新增批注（1）'));run('pdJumpAnnotationDiff("modified",0)');assert.equal(ctx.jumped,1);n++;
 ctx.items=[{kind:'del',page:1,oldText:'deleted-text',newText:'',beforeA:'',afterA:'',beforeB:'',afterB:''},{kind:'add',page:2,newText:'added-text',oldText:'',beforeA:'',afterA:'',beforeB:'',afterB:''}];run('PDFV.diff=items;pdDiffFilter("add")');html=els['pd-diff-list'].innerHTML;assert.ok(html.includes('added-text'));assert.ok(!html.includes('deleted-text'));assert.ok(html.includes('pdJumpDiff(1)'));run('pdDiffFilter("all")');html=els['pd-diff-list'].innerHTML;assert.ok(html.includes('deleted-text'));assert.ok(html.includes('全部（5）'));n++;
 console.log(`${n}/${n} PDF annotation comparison/tab filter tests passed; actual functions, no real files`);
})().catch(e=>{console.error(e);process.exitCode=1});
