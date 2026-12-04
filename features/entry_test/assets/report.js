(function(){
  var links=[].slice.call(document.querySelectorAll('.toc a[href^="#"]'));
  var sections=links.map(function(a){
    return document.getElementById(a.getAttribute('href').slice(1));
  });
  var current=null;
  function mark(){
    // 以视口上沿往下 96px 为判据：正在读的那一节，标题刚被顶到目录下方
    var line=window.scrollY+96, index=-1;
    sections.forEach(function(el,i){if(el&&el.offsetTop<=line){index=i;}});
    var next=index>=0?sections[index]:null;
    if(next===current){return;}
    current=next;
    links.forEach(function(a){a.classList.remove('on');});
    if(next){var i=sections.indexOf(next);if(i>=0){links[i].classList.add('on');}}
  }
  // 直接在 scroll 里算：全篇只有八个分节，读八次 offsetTop 的代价远小于
  // 一层节流带来的"滚到底了高亮还在上一节"。滚动事件本身已由浏览器合并。
  window.addEventListener('scroll',mark,{passive:true});
  window.addEventListener('resize',mark);
  mark();
  var print=document.getElementById('btn-print');
  if(print){print.addEventListener('click',function(){window.print();});}

  // ── 解说开关：默认只给结论（body.compact），按一下展开每节的判据与脚注。
  // 报告是单文件发出去的，读者手边没有技术报告；口径不能只存在于另一个文件里。
  var notesBtn=document.getElementById('btn-notes');
  if(notesBtn){
    var notesSet=function(show){
      document.body.classList.toggle('compact',!show);
      notesBtn.setAttribute('aria-pressed',show?'true':'false');
      notesBtn.setAttribute('title',show?'收起判据与统计口径':'显示每节的判据与统计口径');
      notesBtn.textContent=show?'隐藏解说':'显示解说';
    };
    notesBtn.addEventListener('click',function(){
      notesSet(document.body.classList.contains('compact'));
    });
  }

  // ── 块级折叠：2.1–2.5 每块自己一个按钮，长表（矩阵、树）收起来就一屏
  function blkSet(box, folded){
    box.classList.toggle('closed',folded);
    var btn=box.querySelector('.blk-toggle');
    if(!btn){return;}
    btn.setAttribute('aria-expanded',folded?'false':'true');
    btn.setAttribute('title',folded?'展开这一块':'收起这一块');
    var lbl=btn.querySelector('.lbl');
    if(lbl){lbl.textContent=folded?'展开':'收起';}
  }
  // 点标题行任意处都能收放（按钮在行内，click 冒泡上来由这里统一处理）
  [].forEach.call(document.querySelectorAll('.blk'),function(box){
    var head=box.querySelector('.blk-h');
    if(head){head.addEventListener('click',function(){
      blkSet(box,!box.classList.contains('closed'));
    });}
  });

  // ── 导出 Excel：全量数据在同名 JSON 节点里，本地拼 CSV，不请求任何服务
  var exportBtn=document.getElementById('btn-export');
  var dataNode=document.getElementById('leads-data');
  if(exportBtn&&dataNode){
    exportBtn.addEventListener('click',function(){
      var data=JSON.parse(dataNode.textContent);
      function cell(v){
        var s=(v===null||v===undefined)?'':String(v);
        return /[",\n\r]/.test(s)?'"'+s.replace(/"/g,'""')+'"':s;
      }
      var lines=[data.columns.map(cell).join(',')];
      data.rows.forEach(function(r){lines.push(r.map(cell).join(','));});
      var blob=new Blob(['\ufeff'+lines.join('\r\n')],{type:'text/csv;charset=utf-8'});
      var a=document.createElement('a');
      a.href=URL.createObjectURL(blob);
      a.download=data.name||'异常线索.csv';
      document.body.appendChild(a);a.click();
      setTimeout(function(){URL.revokeObjectURL(a.href);a.remove();},200);
    });
  }

  // ── 定高滚动框：真溢出才提示，提示文案按方向给（只有上下 / 只有左右 / 两者都有）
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

  // ── 异常线索表：搜索 + 「全部 / 仅超重要性水平 / 仅最终异常」共用一个可见性状态
  // 两件事都改「这一行显不显示」，各自写 tr.hidden 会互相覆盖：先筛"仅超重要性"，
  // 再搜一个词，搜索那一遍会把被筛掉的行又放出来。所以合并到一个 apply 里。
  var search=document.getElementById('lead-search');
  var leadsTable=document.getElementById('leads-table');
  var segBtns=document.querySelectorAll('.sbtn[data-leads-filter]');
  if(search&&leadsTable){
    var rows=[].slice.call(leadsTable.tBodies[0].rows);
    var counter=document.getElementById('lead-count');
    var over=-1,finalCol=-1;
    [].forEach.call(leadsTable.tHead.rows[0].cells,function(th,i){
      var name=th.textContent.trim();
      if(name==='是否超过重要性水平'){over=i;}
      if(name==='最终异常凭证'){finalCol=i;}
    });
    var mode='all';
    var apply=function(){
      var q=search.value.trim().toLowerCase();
      var shown=0;
      rows.forEach(function(tr){
        var hit=!q||tr.textContent.toLowerCase().indexOf(q)>=0;
        var big=mode==='all'
          ||(mode==='over'&&over>-1&&tr.cells[over]
             &&tr.cells[over].textContent.trim()==='是')
          ||(mode==='final'&&finalCol>-1&&tr.cells[finalCol]
             &&tr.cells[finalCol].textContent.trim()==='是');
        var on=hit&&big;
        tr.hidden=!on;
        if(on){shown++;}
      });
      if(counter){
        counter.textContent=(q||mode!=='all')
          ?('显示 '+shown+' / '+rows.length+' 行'):(rows.length+' 行');
      }
      syncHints();
    };
    search.addEventListener('input',apply);
    [].forEach.call(segBtns,function(b){
      b.addEventListener('click',function(){
        mode=b.getAttribute('data-leads-filter')||'all';
        [].forEach.call(segBtns,function(x){x.classList.toggle('on',x===b);});
        apply();
      });
    });
    apply();
  }

  // ── 回到顶部：滚过两屏才出现，免得盖住正文
  var top=document.getElementById('btn-top');
  if(top){
    var topSync=function(){top.classList.toggle('on',window.scrollY>700);};
    window.addEventListener('scroll',topSync,{passive:true});
    top.addEventListener('click',function(){window.scrollTo({top:0,behavior:'smooth'});});
    topSync();
  }

  // ── 分节折叠：点标题行或按钮都能收放；目录跳转时自动展开，免得跳到一条空标题
  function foldSet(section, folded){
    var body=document.getElementById(section.id+'-body');
    var btn=section.querySelector('.fold');
    if(!body||!btn){return;}
    body.style.display=folded?'none':'';
    section.classList.toggle('folded',folded);
    btn.setAttribute('aria-expanded',folded?'false':'true');
    btn.setAttribute('title',folded?'展开这一节':'收起这一节');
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
  // 按钮不另绑事件：它就在标题行里，点击冒泡上去由上面那个处理器统一收放，
  // 键盘回车触发的也是 click，一样有效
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

  // ── 2.4 矩阵：列构成 / 行构成切换（只改颜色与数字，不重排表格）
  function mxBg(v,a){
    if(a<0){return 'rgba(168,86,74,'+(0.05+0.55*Math.min(1,Math.sqrt(Math.abs(v))*1.15)).toFixed(3)+')';}
    return 'rgba(63,122,97,'+(0.02+0.66*Math.min(1,Math.sqrt(Math.max(v,0))*1.10)).toFixed(3)+')';
  }
  var mxMode='col';
  function mxPaint(){
    [].forEach.call(document.querySelectorAll('td.mx-cell'),function(td){
      if(td.dataset.c===undefined){return;}
      var v=parseFloat(mxMode==='row'?td.dataset.r:td.dataset.c)||0;
      var a=parseFloat(td.dataset.a)||0;
      td.style.background=mxBg(v,a);
      td.textContent=Math.abs(v)>=0.08?(v*100).toFixed(0):(a<0?'-':'');
      // 底色深的那格字要翻白；切到行构成后同一格可能变浅，这里必须跟着改回来
      td.classList.toggle('in', Math.abs(v)>=0.48);
    });
  }
  [].forEach.call(document.querySelectorAll('.mxseg button'),function(btn){
    btn.addEventListener('click',function(){
      [].forEach.call(document.querySelectorAll('.mxseg button'),function(b){b.classList.remove('on');});
      btn.classList.add('on'); mxMode=btn.dataset.mx; mxPaint();
    });
  });
  mxPaint();

  // ── 2.4 矩阵：鼠标落在哪一格，把那一行、那一列的标题一起点亮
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
    });
    mxTable.addEventListener('mouseleave',mxClear);
  }

  // ── 2.5 连接图谱：切换根科目
  function trSync(){
    var box=document.querySelector('.tr-panes');
    var wrap=document.querySelector('.tr-wrap');
    if(!box||!wrap){return;}
    // 只按当前可见的那一棵树判断：别的树是 display:none，撑不高容器
    var over = box.scrollHeight - box.clientHeight > 8;
    wrap.classList.toggle('scrollable', over);
    if(!over){box.scrollTop=0;return;}
    // 根节点在树的正中，长树滚到 0 会先看到一片叶子。按 SVG 的比例把根节点
    // 摆到框的中间，一进来就能看见"从哪个科目出发"
    var pane=box.querySelector('.tr-pane.on');
    var svg=pane&&pane.querySelector('svg');
    var root=pane&&pane.querySelector('.tr-root-name');
    if(!svg||!root){return;}
    var vb=svg.viewBox&&svg.viewBox.baseVal;
    var boxW=svg.getBoundingClientRect().width;
    if(!vb||!vb.width||!boxW){return;}
    var scale=boxW/vb.width;
    var y=parseFloat(root.getAttribute('y'))*scale;
    if(isFinite(y)){box.scrollTop=Math.max(0,y-box.clientHeight/2);}
  }
  [].forEach.call(document.querySelectorAll('.tr-tab'), function(btn){
    btn.addEventListener('click', function(){
      var i = btn.dataset.tr;
      [].forEach.call(document.querySelectorAll('.tr-tab'), function(b){
        b.classList.toggle('on', b === btn);
      });
      [].forEach.call(document.querySelectorAll('.tr-pane'), function(p){
        p.classList.toggle('on', p.dataset.tr === i);
      });
      trSync();
    });
  });
  window.addEventListener('resize',trSync);
  window.addEventListener('load',trSync);   // 脚本在 body 末尾执行时还没排版，量出来是 0
  trSync();
})();
