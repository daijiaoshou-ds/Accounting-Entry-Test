/* 会计分录测试报告 · 交互层
 *
 * 全部是锦上添花：图与表已由 Python 渲染成 HTML/SVG，禁用脚本后报告照样完整可读。
 * 这里只加：目录高亮与进度、主题切换、命令面板、桑基/矩阵/树的悬停与联动、
 * 03 表的搜索/筛选/排序/抽屉、导出、回到顶部。
 */
(function(){
  'use strict';
  var root=document.documentElement;
  var reduced=window.matchMedia&&
    window.matchMedia('(prefers-reduced-motion:reduce)').matches;

  /* ── 主题：深色默认，浅色可切，记住选择 ───────────────────────────── */
  var THEME_KEY='entry_test_report_theme';
  function applyTheme(t){
    root.setAttribute('data-theme',t);
    var btn=document.getElementById('btn-theme');
    if(btn){btn.setAttribute('aria-pressed',t==='light'?'true':'false');
      var lbl=btn.querySelector('span');
      if(lbl){lbl.textContent=t==='light'?'深色':'浅色';}}
    try{localStorage.setItem(THEME_KEY,t);}catch(e){}
  }
  (function(){
    var saved=null;
    try{saved=localStorage.getItem(THEME_KEY);}catch(e){}
    // 不跟随系统：审计报告默认深色是这份版式的设计决定，只在用户显式选过才用浅色
    applyTheme(saved==='light'?'light':'dark');
  })();
  var themeBtn=document.getElementById('btn-theme');
  if(themeBtn){
    themeBtn.addEventListener('click',function(){
      applyTheme(root.getAttribute('data-theme')==='light'?'dark':'light');
    });
  }

  /* ── 只看结论 / 显示解说 ──────────────────────────────────────────── */
  var compactBtn=document.getElementById('btn-compact');
  if(compactBtn){
    compactBtn.addEventListener('click',function(){
      var on=document.body.classList.toggle('compact');
      compactBtn.setAttribute('aria-pressed',on?'true':'false');
      var lbl=compactBtn.querySelector('span');
      if(lbl){lbl.textContent=on?'显示解说':'只看结论';}
    });
  }

  /* ── 目录高亮 + 阅读进度 ──────────────────────────────────────────── */
  var links=[].slice.call(document.querySelectorAll('.toc a[href^="#"]'));
  var sections=links.map(function(a){
    return document.getElementById(a.getAttribute('href').slice(1));
  });
  var current=null;
  function mark(){
    var line=window.scrollY+120, index=-1;
    sections.forEach(function(el,i){
      if(el&&el.getBoundingClientRect().top+window.scrollY<=line){index=i;}
    });
    var next=index>=0?sections[index]:null;
    if(next!==current){
      current=next;
      links.forEach(function(a){a.classList.remove('on');});
      if(next){
        var i=sections.indexOf(next);
        if(i>=0){
          links[i].classList.add('on');
          // 窄屏目录是横向的：把当前项滚进视野
          var toc=links[i].parentNode;
          if(toc&&toc.scrollWidth>toc.clientWidth+4){
            var r=links[i].getBoundingClientRect(), pr=toc.getBoundingClientRect();
            if(r.left<pr.left||r.right>pr.right){
              toc.scrollLeft+=r.left-pr.left-(pr.width-r.width)/2;
            }
          }
        }
      }
    }
    // 进度：按整篇文档算，不按节
    var doc=document.documentElement;
    var max=doc.scrollHeight-doc.clientHeight;
    var pct=max>0?Math.min(1,Math.max(0,window.scrollY/max)):0;
    var bar=document.getElementById('rail-prog-bar');
    if(bar){bar.style.width=(pct*100).toFixed(1)+'%';}
    var txt=document.getElementById('rail-prog-txt');
    if(txt){txt.textContent=Math.round(pct*100)+'%';}
  }
  window.addEventListener('scroll',mark,{passive:true});
  window.addEventListener('resize',mark);
  mark();

  /* ── 折叠：节与块 ─────────────────────────────────────────────────── */
  function foldSet(section,folded){
    var body=section.querySelector(':scope > .sec-body');
    var btn=section.querySelector(':scope > .sec-head .fold');
    if(!body||!btn){return;}
    body.style.display=folded?'none':'';
    section.classList.toggle('folded',folded);
    btn.setAttribute('aria-expanded',folded?'false':'true');
    var lbl=btn.querySelector('.lbl');
    if(lbl){lbl.textContent=folded?'展开':'收起';}
  }
  function blkSet(box,folded){
    box.classList.toggle('closed',folded);
    var btn=box.querySelector('.blk-toggle');
    if(!btn){return;}
    btn.setAttribute('aria-expanded',folded?'false':'true');
    var lbl=btn.querySelector('.lbl');
    if(lbl){lbl.textContent=folded?'展开':'收起';}
  }
  [].forEach.call(document.querySelectorAll('section > .sec-head'),function(head){
    head.addEventListener('click',function(e){
      if(e.target.closest('a')){return;}
      var section=head.parentNode;
      foldSet(section,!section.classList.contains('folded'));
    });
  });
  [].forEach.call(document.querySelectorAll('.blk'),function(box){
    var head=box.querySelector('.blk-h');
    if(head){head.addEventListener('click',function(){
      blkSet(box,!box.classList.contains('closed'));
    });}
  });
  links.forEach(function(a){
    a.addEventListener('click',function(){
      var target=document.getElementById(a.getAttribute('href').slice(1));
      if(!target){return;}
      var section=target.closest('section');
      if(section){foldSet(section,false);}
      var blk=target.closest('.blk');
      if(blk){blkSet(blk,false);}
    });
  });

  /* ── 悬浮提示：矩阵 / 桑基 / 树共用一个浮层 ───────────────────────── */
  var tip=document.getElementById('tip');
  function showTip(html,evt){
    if(!tip){return;}
    tip.innerHTML=html;
    tip.classList.add('on');
    moveTip(evt);
  }
  function moveTip(evt){
    if(!tip||!tip.classList.contains('on')){return;}
    var pad=14, w=tip.offsetWidth, h=tip.offsetHeight;
    var x=evt.clientX+pad, y=evt.clientY+pad;
    if(x+w>window.innerWidth-8){x=evt.clientX-w-pad;}
    if(y+h>window.innerHeight-8){y=evt.clientY-h-pad;}
    tip.style.left=Math.max(8,x)+'px';
    tip.style.top=Math.max(8,y)+'px';
  }
  function hideTip(){if(tip){tip.classList.remove('on');}}

  /* ── 2.4 桑基图：悬停一条带子，点一个节点锁定 ─────────────────────── */
  var sk=document.querySelector('.sk-svg');
  if(sk){
    var skLinks=[].slice.call(sk.querySelectorAll('.sk-link'));
    var skNodes=[].slice.call(sk.querySelectorAll('.sk-node'));
    function skClear(){
      sk.classList.remove('sk-dim');
      skLinks.forEach(function(l){l.classList.remove('on');});
      skNodes.forEach(function(n){n.classList.remove('on');});
    }
    function skFocus(key){
      sk.classList.add('sk-dim');
      skLinks.forEach(function(l){
        if(l.dataset.s===key||l.dataset.t===key){l.classList.add('on');}
      });
      skNodes.forEach(function(n){
        if(n.dataset.k===key){n.classList.add('on');}
      });
    }
    skLinks.forEach(function(l){
      l.addEventListener('mouseenter',function(e){
        skClear(); l.classList.add('on');
        showTip('<b>'+l.dataset.sn+' → '+l.dataset.tn+'</b>'
          +'<i>'+l.dataset.amt+' 万元 · 占「'+l.dataset.tn+'」'+l.dataset.share+'</i>',e);
      });
      l.addEventListener('mousemove',moveTip);
      l.addEventListener('mouseleave',function(){skClear();hideTip();});
    });
    skNodes.forEach(function(n){
      n.addEventListener('mouseenter',function(e){
        skFocus(n.dataset.k);
        showTip('<b>'+n.dataset.nm+'</b><i>'+n.dataset.side+' · '
          +n.dataset.amt+' 万元 · '+n.dataset.cnt+' 条流向</i>',e);
      });
      n.addEventListener('mousemove',moveTip);
      n.addEventListener('mouseleave',function(){skClear();hideTip();});
    });
  }

  /* ── 2.4 流向图 ↔ 矩阵：同一块里两张图互切 ────────────────────────── */
  [].forEach.call(document.querySelectorAll('.sk-seg button[data-view]'),function(btn){
    btn.addEventListener('click',function(){
      var box=btn.closest('.views');
      if(!box){return;}
      var want=btn.dataset.view;
      [].forEach.call(box.querySelectorAll('.sk-seg button'),function(b){
        b.classList.toggle('on',b===btn);
      });
      [].forEach.call(box.querySelectorAll('.view'),function(v){
        v.classList.toggle('on',v.dataset.view===want);
      });
      // 切到矩阵要重画底色：它在 display:none 时量不到尺寸
      if(want==='mx'){mxPaint();}
    });
  });

  /* ── 2.4 矩阵：列/行构成切换 + 十字准星 ───────────────────────────── */
  function mxBg(v,a){
    var t=Math.min(1,Math.sqrt(Math.abs(v))*1.15);
    if(a<0){return 'rgba(240,104,95,'+(0.06+0.6*t).toFixed(3)+')';}
    return 'rgba(56,198,146,'+(0.04+0.7*Math.min(1,Math.sqrt(Math.max(v,0))*1.1)).toFixed(3)+')';
  }
  var mxMode='col';
  function mxPaint(){
    [].forEach.call(document.querySelectorAll('td.mx-cell'),function(td){
      if(td.dataset.c===undefined){return;}
      var v=parseFloat(mxMode==='row'?td.dataset.r:td.dataset.c)||0;
      var a=parseFloat(td.dataset.a)||0;
      td.style.background=mxBg(v,a);
      td.textContent=Math.abs(v)>=0.08?(v*100).toFixed(0):(a<0?'-':'');
      td.classList.toggle('in',Math.abs(v)>=0.5);
    });
  }
  [].forEach.call(document.querySelectorAll('.mxseg button'),function(btn){
    btn.addEventListener('click',function(){
      [].forEach.call(document.querySelectorAll('.mxseg button'),function(b){
        b.classList.remove('on');
      });
      btn.classList.add('on'); mxMode=btn.dataset.mx; mxPaint();
    });
  });
  mxPaint();

  var mxTable=document.querySelector('table.mx');
  if(mxTable){
    var rowHeads=[].slice.call(mxTable.querySelectorAll('tbody th.r'));
    var colHeads=[].slice.call(mxTable.querySelectorAll('thead th.c'));
    var mxCells=[].slice.call(mxTable.querySelectorAll('td.mx-cell'));
    function mxClear(){
      mxCells.forEach(function(c){c.classList.remove('hl');});
      rowHeads.forEach(function(t){t.classList.remove('hl');});
      colHeads.forEach(function(t){t.classList.remove('hl');});
    }
    mxTable.addEventListener('mouseover',function(e){
      var td=e.target&&e.target.closest?e.target.closest('td'):null;
      if(!td||td.dataset.i===undefined){return;}
      var i=td.dataset.i, j=td.dataset.j;
      mxClear();
      mxCells.forEach(function(c){
        if(c.dataset.i===i||c.dataset.j===j){c.classList.add('hl');}
      });
      if(rowHeads[+i]){rowHeads[+i].classList.add('hl');}
      if(colHeads[+j]){colHeads[+j].classList.add('hl');}
      if(td.dataset.a!==undefined&&td.dataset.a!==''){
        var amt=parseFloat(td.dataset.a)||0;
        var sc=parseFloat(td.dataset.c)||0, sr=parseFloat(td.dataset.r)||0;
        showTip('<b>'+td.dataset.rn+' → '+td.dataset.cn+'</b>'
          +'<i>'+(amt/1e4).toLocaleString('zh-CN',{maximumFractionDigits:1})
          +' 万元</i><br><i>占「'+td.dataset.cn+'」'+(sc*100).toFixed(1)
          +'% · 占「'+td.dataset.rn+'」'+(sr*100).toFixed(1)+'%</i>',e);
      }
    });
    mxTable.addEventListener('mousemove',moveTip);
    mxTable.addEventListener('mouseleave',function(){mxClear();hideTip();});
  }

  /* ── 2.5 树：切根 + 悬停点亮整条来路 ─────────────────────────────── */
  function trSync(){
    var box=document.querySelector('.tr-panes');
    var wrap=document.querySelector('.tr-wrap');
    if(!box||!wrap){return;}
    var over=box.scrollHeight-box.clientHeight>8;
    wrap.classList.toggle('scrollable',over);
    if(!over){box.scrollTop=0;return;}
    // 根节点在树的正中：滚到 0 会先看到一片叶子，按 SVG 比例把根摆到框中间
    var pane=box.querySelector('.tr-pane.on');
    var svg=pane&&pane.querySelector('svg');
    var rootNode=pane&&pane.querySelector('.tr-root-name');
    if(!svg||!rootNode){return;}
    var vb=svg.viewBox&&svg.viewBox.baseVal;
    var boxW=svg.getBoundingClientRect().width;
    if(!vb||!vb.width||!boxW){return;}
    var scale=boxW/vb.width;
    var y=parseFloat(rootNode.getAttribute('y'))*scale;
    if(isFinite(y)){box.scrollTop=Math.max(0,y-box.clientHeight/2);}
  }
  [].forEach.call(document.querySelectorAll('.tr-tab'),function(btn){
    btn.addEventListener('click',function(){
      var i=btn.dataset.tr;
      [].forEach.call(document.querySelectorAll('.tr-tab'),function(b){
        b.classList.toggle('on',b===btn);
      });
      [].forEach.call(document.querySelectorAll('.tr-pane'),function(p){
        p.classList.toggle('on',p.dataset.tr===i);
      });
      trSync();
    });
  });
  window.addEventListener('resize',trSync);
  window.addEventListener('load',trSync);
  trSync();

  [].forEach.call(document.querySelectorAll('.tr-pane'),function(pane){
    var paths=[].slice.call(pane.querySelectorAll('.tr-lines path'));
    var nodes=[].slice.call(pane.querySelectorAll('.tr-node'));
    function clear(){
      paths.forEach(function(p){p.classList.remove('on');});
      nodes.forEach(function(n){n.classList.remove('on');});
    }
    nodes.forEach(function(node){
      node.addEventListener('mouseenter',function(e){
        clear();
        // 沿 parent 链往上点亮：读者要看的是"这笔钱怎么走到这儿"
        var chain=node.dataset.chain?node.dataset.chain.split(','):[];
        chain.forEach(function(idx){
          nodes.forEach(function(n){if(n.dataset.i===idx){n.classList.add('on');}});
          paths.forEach(function(p){if(p.dataset.i===idx){p.classList.add('on');}});
        });
        showTip('<b>'+node.dataset.nm+'</b><i>'+node.dataset.tip+'</i>',e);
      });
      node.addEventListener('mousemove',moveTip);
      node.addEventListener('mouseleave',function(){clear();hideTip();});
    });
  });

  /* ── 定高滚动框：真溢出才提示 ─────────────────────────────────────── */
  function syncHints(){
    [].forEach.call(document.querySelectorAll('.scrollbox'),function(box){
      var pane=box.querySelector('.tablewrap.scroll');
      var hint=box.querySelector('.scroll-hint');
      if(!pane||!hint){return;}
      var down=pane.scrollHeight-pane.clientHeight>4;
      var side=pane.scrollWidth-pane.clientWidth>4;
      box.classList.toggle('scroll',down||side);
      var text=[];
      if(down){text.push('↕ 上下滚动');}
      if(side){text.push('↔ 左右滚动');}
      hint.textContent=text.length?('表比框大：'+text.join(' · ')+'，表头固定'):'';
    });
  }
  window.addEventListener('load',syncHints);
  window.addEventListener('resize',syncHints);
  syncHints();

  /* ── 03 异常线索表：搜索 + 筛选 + 排序 + 抽屉 ─────────────────────── */
  var leadsTable=document.getElementById('leads-table');
  var search=document.getElementById('lead-search');
  var counter=document.getElementById('lead-count');
  var segBtns=document.querySelectorAll('.sbtn[data-leads-filter]');
  var colsBtn=document.getElementById('btn-cols');
  var dataNode=document.getElementById('leads-data');
  var drawer=document.getElementById('drawer');
  // 这两个要在 if(leadsTable) 之外可见：Esc 键的处理在文档级，块内函数声明
  // 在严格模式下是块作用域，Esc 会在引用它时抛 ReferenceError、抽屉关不掉。
  var closeDrawer=function(){
    if(!drawer){return;}
    drawer.classList.remove('on');
    drawer.setAttribute('aria-hidden','true');
  };
  var openDrawer=function(){};

  if(leadsTable){
    var tbody=leadsTable.tBodies[0];
    var rows=[].slice.call(tbody.rows);
    var over=-1, finalCol=-1, vCol=-1;
    [].forEach.call(leadsTable.tHead.rows[0].cells,function(th,i){
      var name=th.textContent.replace(/[⇅↑↓]/g,'').trim();
      if(name==='是否超过重要性水平'){over=i;}
      if(name==='最终异常凭证'){finalCol=i;}
      if(name==='凭证编号'||name==='凭证号'||name==='凭证字号'){vCol=i;}
    });
    var mode='all', sortCol=-1, sortDir=0;

    function cellText(tr,i){return tr.cells[i]?tr.cells[i].textContent.trim():'';}

    function apply(){
      var q=search?search.value.trim().toLowerCase():'';
      var shown=0;
      rows.forEach(function(tr){
        var hit=!q||tr.textContent.toLowerCase().indexOf(q)>=0;
        var big=mode==='all'
          ||(mode==='over'&&over>-1&&cellText(tr,over)==='是')
          ||(mode==='final'&&finalCol>-1&&cellText(tr,finalCol)==='是');
        var on=hit&&big;
        tr.hidden=!on;
        if(on){shown++;}
      });
      if(counter){
        counter.textContent=(q||mode!=='all')
          ?('显示 '+shown+' / '+rows.length+' 行'):(rows.length+' 行');
      }
      syncHints();
    }

    // 排序：金额列按数值比，其余按文字。空行沉底。
    function isNumericCol(i){
      var probe=rows.find(function(r){return cellText(r,i)!=='';});
      return !!(probe&&/^-?[\d,.]+$/.test(cellText(probe,i)));
    }
    function sortRows(){
      if(sortCol<0){return;}
      var dir=sortDir===1?1:-1;
      var numeric=isNumericCol(sortCol);
      rows.sort(function(a,b){
        var av=cellText(a,sortCol), bv=cellText(b,sortCol);
        if(numeric){
          var an=parseFloat(av.replace(/[^\d.\-]/g,''));
          var bn=parseFloat(bv.replace(/[^\d.\-]/g,''));
          if(isNaN(an)&&isNaN(bn)){return 0;}
          if(isNaN(an)){return 1;}
          if(isNaN(bn)){return -1;}
          return (an-bn)*dir;
        }
        return av.localeCompare(bv,'zh-Hans-CN')*dir;
      });
      rows.forEach(function(tr){tbody.appendChild(tr);});
    }

    [].forEach.call(leadsTable.tHead.rows[0].cells,function(th,i){
      th.classList.add('sortable');
      th.addEventListener('click',function(){
        if(sortCol===i){sortDir=sortDir===1?-1:(sortDir===-1?0:1);}
        // 金额第一次点先给大的：审计员找的是大头，不是最小的那笔
        else{sortCol=i;sortDir=isNumericCol(i)?-1:1;}
        [].forEach.call(leadsTable.tHead.rows[0].cells,function(x){
          x.classList.remove('asc','desc');
        });
        if(sortDir===1){th.classList.add('asc');}
        else if(sortDir===-1){th.classList.add('desc');}
        else{sortCol=-1;}
        sortRows(); apply();
      });
    });

    if(search){search.addEventListener('input',apply);}
    [].forEach.call(segBtns,function(b){
      b.addEventListener('click',function(){
        mode=b.getAttribute('data-leads-filter')||'all';
        [].forEach.call(segBtns,function(x){x.classList.toggle('on',x===b);});
        apply();
      });
    });
    apply();

    /* 核心列 / 全部列：默认只给主线，按钮展开其余列。
       搜索始终扫整行 textContent，所以藏在后面的列也能搜到。 */
    if(colsBtn){
      var allLabel=colsBtn.textContent.trim();
      colsBtn.setAttribute('data-all',allLabel);
      colsBtn.setAttribute('data-core','只看核心列');
      colsBtn.addEventListener('click',function(){
        var on=leadsTable.classList.toggle('allcols');
        colsBtn.setAttribute('aria-pressed',on?'true':'false');
        colsBtn.textContent=on?'只看核心列':allLabel;
        if(leadsTable.dataset.minCore&&leadsTable.dataset.minAll){
          leadsTable.style.minWidth=(on?leadsTable.dataset.minAll
            :leadsTable.dataset.minCore)+'px';
        }
        syncHints();
      });
    }

    /* 抽屉：点一行，把整张凭证按借方 / 贷方两栏还原。
       数据来自 export.rows（03 表导出的全量行，不是屏幕上取样的 200 行），
       所以同一张凭证的贷方行不会因为没进样本而缺席。 */
    var dTitle=document.getElementById('drawer-title');
    var dSub=document.getElementById('drawer-sub');
    var dBody=document.getElementById('drawer-body');
    var payload=null, byVoucher={}, colIndex={};
    if(dataNode){
      try{payload=JSON.parse(dataNode.textContent);}catch(err){payload=null;}
    }
    if(payload&&payload.columns){
      payload.columns.forEach(function(name,i){colIndex[name]=i;});
      (payload.rows||[]).forEach(function(row){
        var vid=String(row[colIndex['凭证编号']]||'').trim();
        if(!vid){return;}
        (byVoucher[vid]||(byVoucher[vid]=[])).push(row);
      });
    }
    function esc(v){
      return String(v==null?'':v).replace(/&/g,'&amp;').replace(/</g,'&lt;')
        .replace(/>/g,'&gt;').replace(/"/g,'&quot;');
    }
    function num(v){
      var n=parseFloat(String(v==null?'':v).replace(/,/g,''));
      return isFinite(n)?n:0;
    }
    function money(v){
      var text=String(v==null?'':v).trim();
      if(!text){return '';}
      var n=num(text);
      return n.toLocaleString('zh-CN',{minimumFractionDigits:2,maximumFractionDigits:2});
    }
    function cellOf(row,name){
      if(Array.isArray(row)){
        var i=colIndex[name];
        return i===undefined?'':row[i];
      }
      return row[name]==null?'':row[name];
    }
    function vidOf(tr){
      if(tr.dataset&&tr.dataset.vid){return tr.dataset.vid;}
      if(vCol>-1&&tr.cells[vCol]){
        return tr.cells[vCol].title||cellText(tr,vCol);
      }
      return '';
    }
    openDrawer=function(tr){
      if(!drawer||!dBody){return;}
      var vid=vidOf(tr);
      var rows=(byVoucher[vid]||[]).slice();
      if(!rows.length){
        // 没有导出数据时退回当前行：至少还能看到这一行的科目与借贷
        var one={};
        var heads=[].slice.call(leadsTable.tHead.rows[0].cells)
          .map(function(th){return th.textContent.replace(/[⇅↑↓]/g,'').trim();});
        heads.forEach(function(h,i){one[h]=cellText(tr,i);});
        rows=[one];
      }
      var first=rows[0]||{};
      if(dTitle){dTitle.textContent=vid||'分录明细';}
      if(dSub){
        var bits=[cellOf(first,'制单日期'),cellOf(first,'业务群')].filter(Boolean);
        bits.push(rows.length+' 行分录');
        dSub.textContent=bits.join(' · ');
      }

      var metaFields=[['摘要',cellOf(first,'摘要')],['制单人',cellOf(first,'制单人')],
        ['审核人',cellOf(first,'审核人')],['记账人',cellOf(first,'记账人')],
        ['部门',cellOf(first,'部门名称')],['系统',cellOf(first,'系统名')],
        ['会计分录特征',cellOf(first,'会计分录特征')]];
      var metaHtml=metaFields.filter(function(f){return String(f[1]||'').trim();})
        .map(function(f){return '<div><span>'+esc(f[0])+'</span><b>'+esc(f[1])+'</b></div>';})
        .join('');

      var sumD=0,sumC=0;
      var rowsHtml=rows.map(function(row){
        var debit=cellOf(row,'借方金额'), credit=cellOf(row,'贷方金额');
        sumD+=num(debit); sumC+=num(credit);
        var subject=cellOf(row,'科目名称')||cellOf(row,'会计科目')||cellOf(row,'一级科目');
        var level=cellOf(row,'一级科目');
        var levelHtml=(level&&level!==subject)?'<i>'+esc(level)+'</i>':'';
        return '<tr><td class="sm">'+esc(cellOf(row,'摘要')||'—')+'</td>'+
          '<td class="nm">'+esc(subject||'（未填科目）')+levelHtml+'</td>'+
          '<td class="num">'+(money(debit)||'—')+'</td>'+
          '<td class="num">'+(money(credit)||'—')+'</td></tr>';
      }).join('');

      var reasons=[], seen={};
      rows.forEach(function(row){
        String(cellOf(row,'异常原因')||'').split('；').forEach(function(why){
          why=why.trim();
          if(why&&!seen[why]){seen[why]=1;reasons.push(why);}
        });
      });
      var over=cellOf(first,'是否超过重要性水平');
      var final=cellOf(first,'最终异常凭证');
      var ai=cellOf(first,'AI复核后修改');
      var leadsHtml=reasons.map(function(why){
        return '<li><b>'+esc(why)+'</b>'+
          '<span class="badge '+(over==='是'?'warn':'mute')+'">超重要性 '+esc(over||'—')+'</span>'+
          '<span class="badge '+(final==='是'?'bad':'mute')+'">最终异常 '+esc(final||'—')+'</span>'+
          '<span class="badge '+(ai==='是'?'warn':'mute')+'">AI 改判 '+esc(ai||'—')+'</span></li>';
      }).join('');

      var balanced=Math.abs(sumD-sumC)<0.01;
      var diff=Math.abs(sumD-sumC);
      var html='';
      if(metaHtml){html+='<div class="d-meta">'+metaHtml+'</div>';}
      html+='<div class="d-sec">整张凭证 · '+rows.length+' 行分录</div>'+
        '<table class="voucher"><thead><tr><th>摘要</th><th>科目</th>'+
        '<th class="num">借方</th><th class="num">贷方</th></tr></thead><tbody>'+rowsHtml+
        '</tbody><tfoot><tr><td colspan="2">凭证合计</td>'+
        '<td class="num">'+(money(sumD)||'—')+'</td>'+
        '<td class="num">'+(money(sumC)||'—')+'</td></tr></tfoot></table>'+
        '<div class="d-balance"><span class="badge '+(balanced?'ok':'warn')+'">'+
        (balanced?'✓ 借贷相等':'借贷不等')+'</span>'+
        (balanced?'<span>整张凭证借、贷两边合计一致。</span>'
          :'<span>差额 '+esc(money(diff))+' 元。</span>')+
        '</div>'+
        '<div class="d-sec">本凭证命中的线索（'+reasons.length+' 条）</div>'+
        '<ul class="d-leads">'+(leadsHtml||'<li><b>—</b></li>')+'</ul>'+
        '<p class="d-note">按原分录顺序列出整张凭证，不截取样行；借方 / 贷方合计用于核对凭证是否平衡。'+
        '「异常原因」是凭证级标记，同一凭证的每一行都会重复；哪一笔是主角看原因里的科目名。</p>';
      dBody.innerHTML=html;
      dBody.scrollTop=0;
      drawer.classList.add('on');
      drawer.setAttribute('aria-hidden','false');
    };
    tbody.addEventListener('click',function(e){
      var tr=e.target.closest?e.target.closest('tr'):null;
      if(tr&&!tr.hidden){openDrawer(tr);}
    });
    if(drawer){
      drawer.addEventListener('click',function(e){
        if(e.target.classList.contains('veil')||e.target.closest('.x')){
          closeDrawer();
        }
      });
    }

    /* 导出 CSV：全量数据在同名 JSON 节点里，本地拼，不请求任何服务 */
    var exportBtn=document.getElementById('btn-export');
    if(exportBtn&&dataNode){
      exportBtn.addEventListener('click',function(){
        var data=JSON.parse(dataNode.textContent);
        function cell(v){
          var s=(v===null||v===undefined)?'':String(v);
          return /[",\n\r]/.test(s)?'"'+s.replace(/"/g,'""')+'"':s;
        }
        var lines=[data.columns.map(cell).join(',')];
        data.rows.forEach(function(r){lines.push(r.map(cell).join(','));});
        var blob=new Blob(['\ufeff'+lines.join('\r\n')],
          {type:'text/csv;charset=utf-8'});
        var a=document.createElement('a');
        a.href=URL.createObjectURL(blob);
        a.download=data.name||'异常线索.csv';
        document.body.appendChild(a);a.click();
        setTimeout(function(){URL.revokeObjectURL(a.href);a.remove();},200);
      });
    }
  }

  /* ── 回到顶部 ─────────────────────────────────────────────────────── */
  var top=document.getElementById('btn-top');
  if(top){
    var topSync=function(){top.classList.toggle('on',window.scrollY>700);};
    window.addEventListener('scroll',topSync,{passive:true});
    top.addEventListener('click',function(){
      window.scrollTo({top:0,behavior:reduced?'auto':'smooth'});
    });
    topSync();
  }

  var printBtn=document.getElementById('btn-print');
  if(printBtn){printBtn.addEventListener('click',function(){window.print();});}

  /* ── 命令面板：Ctrl/⌘+K 跳节、切主题、打印、导出 ─────────────────── */
  var cmdk=document.getElementById('cmdk');
  if(cmdk){
    var input=cmdk.querySelector('input');
    var list=cmdk.querySelector('.list');
    var items=[];
    // 目录项
    links.forEach(function(a){
      var t=a.querySelector('span');
      items.push({label:(t?t.textContent:a.textContent).trim(),
        hint:'跳转',run:function(){a.click();}});
    });
    items.push({label:'切换深色 / 浅色',hint:'外观',run:function(){
      if(themeBtn){themeBtn.click();}
    }});
    items.push({label:'只看结论 / 显示解说',hint:'外观',run:function(){
      if(compactBtn){compactBtn.click();}
    }});
    items.push({label:'打印 / 存 PDF',hint:'导出',run:function(){
      if(printBtn){printBtn.click();}
    }});
    items.push({label:'导出异常线索 CSV',hint:'导出',run:function(){
      var b=document.getElementById('btn-export'); if(b){b.click();}
    }});
    var sel=0, filtered=items.slice();
    function render(){
      if(!list){return;}
      if(!filtered.length){list.innerHTML='<div class="none">没有匹配项</div>';return;}
      list.innerHTML=filtered.map(function(it,i){
        return '<div class="it'+(i===sel?' sel':'')+'" data-i="'+i+'">'
          +'<b>'+(i<9?(i+1):'')+'</b>'+it.label.replace(/</g,'&lt;')
          +'<em>'+it.hint+'</em></div>';
      }).join('');
    }
    function openCmdk(){
      cmdk.classList.add('on');
      cmdk.setAttribute('aria-hidden','false');
      if(input){input.value='';filtered=items.slice();sel=0;render();input.focus();}
    }
    function closeCmdk(){
      cmdk.classList.remove('on');
      cmdk.setAttribute('aria-hidden','true');
    }
    function runSel(){
      var it=filtered[sel];
      closeCmdk();
      if(it){it.run();}
    }
    var openBtn=document.getElementById('btn-cmdk');
    if(openBtn){openBtn.addEventListener('click',openCmdk);}
    cmdk.addEventListener('click',function(e){
      if(e.target.classList.contains('veil')){closeCmdk();return;}
      var it=e.target.closest?e.target.closest('.it'):null;
      if(it){sel=+it.dataset.i;runSel();}
    });
    if(input){
      input.addEventListener('input',function(){
        var q=input.value.trim().toLowerCase();
        filtered=items.filter(function(it){
          return !q||it.label.toLowerCase().indexOf(q)>=0;
        });
        sel=0;render();
      });
    }
    document.addEventListener('keydown',function(e){
      if((e.metaKey||e.ctrlKey)&&(e.key==='k'||e.key==='K')){
        e.preventDefault();
        if(cmdk.classList.contains('on')){closeCmdk();}else{openCmdk();}
        return;
      }
      if(e.key==='Escape'){
        if(cmdk.classList.contains('on')){closeCmdk();return;}
        if(drawer&&drawer.classList.contains('on')){closeDrawer();return;}
      }
      if(!cmdk.classList.contains('on')){return;}
      if(e.key==='ArrowDown'){
        e.preventDefault();
        sel=filtered.length?(sel+1)%filtered.length:0;render();
      }else if(e.key==='ArrowUp'){
        e.preventDefault();
        sel=filtered.length?(sel-1+filtered.length)%filtered.length:0;render();
      }else if(e.key==='Enter'){
        e.preventDefault();runSel();
      }
    });
  }
})();
