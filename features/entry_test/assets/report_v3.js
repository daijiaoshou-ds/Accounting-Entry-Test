/* 会计分录测试报告 v3 · 交互层
 *
 * 全部是锦上添花：图与表已由 Python 渲染成 HTML/SVG，禁用脚本后报告照样完整可读。
 * 这里只加：目录高亮与进度、块折叠、悬停提示、矩阵行列联动、连接树链路点亮、
 * 03 表的搜索/筛选/排序/全列切换/导出，以及点行还原凭证的抽屉。
 */
(function(){
  'use strict';
  var root=document.documentElement;
  function $(sel,ctx){return (ctx||document).querySelector(sel);}
  function $$(sel,ctx){return [].slice.call((ctx||document).querySelectorAll(sel));}
  function esc(text){
    return String(text==null?'':text).replace(/&/g,'&amp;').replace(/</g,'&lt;')
      .replace(/>/g,'&gt;').replace(/"/g,'&quot;');
  }
  function num(value){
    var n=parseFloat(String(value==null?'':value).replace(/,/g,''));
    return isFinite(n)?n:0;
  }
  function money(value){
    var text=String(value==null?'':value).trim();
    if(!text){return '';}
    var n=num(text);
    return n.toLocaleString('zh-CN',{minimumFractionDigits:2,maximumFractionDigits:2});
  }

  /* ── 目录高亮 + 阅读进度 ─────────────────────────────────────────── */
  var links=$$('.toc a[href^="#"]');
  var sections=links.map(function(a){return document.getElementById(a.getAttribute('href').slice(1));});
  var current=null;
  function mark(){
    var line=window.scrollY+140, index=-1;
    sections.forEach(function(el,i){
      if(el&&el.getBoundingClientRect().top+window.scrollY<=line){index=i;}
    });
    var next=index>=0?sections[index]:null;
    if(next!==current){
      current=next;
      links.forEach(function(a){a.classList.remove('on');});
      if(next){
        var i=sections.indexOf(next);
        if(i>=0){links[i].classList.add('on');}
      }
    }
    var doc=document.documentElement;
    var max=doc.scrollHeight-doc.clientHeight;
    var pct=max>0?Math.min(1,Math.max(0,window.scrollY/max)):0;
    var bar=document.getElementById('toc-prog');
    if(bar){bar.style.width=(pct*100).toFixed(1)+'%';}
  }
  window.addEventListener('scroll',mark,{passive:true});
  window.addEventListener('resize',mark);
  mark();

  var topBtn=document.getElementById('btn-top');
  if(topBtn){
    topBtn.addEventListener('click',function(){window.scrollTo({top:0,behavior:'smooth'});});
  }

  /* ── 块折叠 ─────────────────────────────────────────────────────── */
  $$('.blk .fold').forEach(function(btn){
    btn.addEventListener('click',function(){
      var box=btn.closest('.blk');
      var closed=box.classList.toggle('closed');
      btn.setAttribute('aria-expanded',closed?'false':'true');
      btn.textContent=closed?'展开':'收起';
    });
  });

  /* ── 悬停提示：data-tip 与矩阵格子 ──────────────────────────────── */
  var tip=document.getElementById('tip');
  function showTip(text,x,y){
    if(!tip||!text){return;}
    tip.innerHTML=text;
    tip.classList.add('on');
    tip.setAttribute('aria-hidden','false');
    var w=tip.offsetWidth, h=tip.offsetHeight;
    var left=Math.min(window.innerWidth-w-12,Math.max(12,x+14));
    var top=y+h+26>window.innerHeight?Math.max(12,y-h-12):y+18;
    tip.style.left=left+'px';
    tip.style.top=top+'px';
  }
  function hideTip(){
    if(!tip){return;}
    tip.classList.remove('on');
    tip.setAttribute('aria-hidden','true');
  }
  document.addEventListener('mousemove',function(e){
    var t=e.target.closest?e.target.closest('[data-tip]'):null;
    if(t){showTip(t.getAttribute('data-tip'),e.clientX,e.clientY);return;}
    var cell=e.target.closest?e.target.closest('.mx-cell'):null;
    if(cell&&cell.getAttribute('data-a')){
      var rn=cell.getAttribute('data-rn')||'', cn=cell.getAttribute('data-cn')||'';
      var c=parseFloat(cell.getAttribute('data-c')||'0')*100;
      var r=parseFloat(cell.getAttribute('data-r')||'0')*100;
      var a=num(cell.getAttribute('data-a'));
      showTip('<b>'+esc(rn)+' → '+esc(cn)+'</b><br>金额 '+a.toLocaleString('zh-CN',{minimumFractionDigits:2,maximumFractionDigits:2})+
        ' 元<br>占该列 '+c.toFixed(1)+'% · 占该行 '+r.toFixed(1)+'%',e.clientX,e.clientY);
      return;
    }
    hideTip();
  });
  document.addEventListener('scroll',hideTip,{passive:true});

  /* ── 矩阵：悬停时把这一行这一列的表头一起点亮 ───────────────────── */
  var mx=$('.mx');
  if(mx){
    var colHeads=$$('thead th.c',mx);
    var clear=function(){
      $$('.hl',mx).forEach(function(el){el.classList.remove('hl');});
    };
    mx.addEventListener('mouseover',function(e){
      var cell=e.target.closest('.mx-cell');
      clear();
      if(!cell){return;}
      cell.classList.add('hl');
      var row=cell.parentNode;
      var th=row.querySelector('th.r');
      if(th){th.classList.add('hl');}
      var head=colHeads[cell.cellIndex-1];
      if(head){head.classList.add('hl');}
    });
    mx.addEventListener('mouseleave',clear);
  }

  /* ── 连接树：标签页 + 链路点亮 ─────────────────────────────────── */
  $$('.tr-tab').forEach(function(tab){
    tab.addEventListener('click',function(){
      var id=tab.getAttribute('data-tr');
      var wrap=tab.closest('.tr-wrap');
      $$('.tr-tab',wrap).forEach(function(t){t.classList.toggle('on',t===tab);});
      $$('.tr-pane',wrap).forEach(function(p){
        p.classList.toggle('on',p.getAttribute('data-tr')===id);
      });
    });
  });
  $$('.tr-pane').forEach(function(pane){
    var nodes=$$('.tr-node',pane), linksIn=$$('.tr-link',pane);
    function reset(){
      nodes.forEach(function(n){n.classList.remove('dim','hot');});
      linksIn.forEach(function(l){l.classList.remove('hot');});
    }
    pane.addEventListener('mouseover',function(e){
      var node=e.target.closest('.tr-node');
      if(!node){return;}
      var chain=(node.getAttribute('data-chain')||'').split(',');
      reset();
      nodes.forEach(function(n){
        var inChain=chain.indexOf(n.getAttribute('data-i'))>=0;
        n.classList.add(inChain?'hot':'dim');
      });
      linksIn.forEach(function(l){
        if(chain.indexOf(l.getAttribute('data-i'))>=0){l.classList.add('hot');}
      });
    });
    pane.addEventListener('mouseleave',reset);
  });

  /* ── 03 线索表 ─────────────────────────────────────────────────── */
  var table=document.getElementById('leads-table');
  var search=document.getElementById('lead-search');
  var countEl=document.getElementById('lead-count');
  var segBtns=$$('.seg[data-leads-filter]');
  var colsBtn=document.getElementById('btn-cols');
  var exportBtn=document.getElementById('btn-export');
  var printBtn=document.getElementById('btn-print');
  var dataNode=document.getElementById('leads-data');
  var drawer=document.getElementById('drawer');
  var closeDrawer=function(){
    if(!drawer){return;}
    drawer.classList.remove('on');
    drawer.setAttribute('aria-hidden','true');
  };
  var openDrawer=function(){};

  if(table&&table.tBodies[0]){
    var tbody=table.tBodies[0];
    var allRows=$$('tr',tbody);
    var filter='all';
    var baseCount=countEl?countEl.textContent:'';

    function apply(){
      var q=(search?search.value:'').trim().toLowerCase();
      var shown=0;
      allRows.forEach(function(tr){
        var ok=true;
        if(filter==='over'){ok=tr.getAttribute('data-over')==='是';}
        else if(filter==='final'){ok=tr.getAttribute('data-final')==='是';}
        if(ok&&q){ok=tr.textContent.toLowerCase().indexOf(q)>=0;}
        tr.hidden=!ok;
        if(ok){shown++;}
      });
      if(countEl){
        countEl.textContent=(shown===allRows.length&&!q)
          ?baseCount
          :'显示 '+shown+' / 表内 '+allRows.length+' 行';
      }
    }
    segBtns.forEach(function(btn){
      btn.addEventListener('click',function(){
        filter=btn.getAttribute('data-leads-filter');
        segBtns.forEach(function(b){b.classList.toggle('on',b===btn);});
        apply();
      });
    });
    if(search){search.addEventListener('input',apply);}

    /* 排序：数字列按数值比，其余按中文序 */
    $$('th.sortable',table).forEach(function(th){
      th.addEventListener('click',function(){
        var i=parseInt(th.getAttribute('data-i'),10);
        var isNum=th.getAttribute('data-num')==='1';
        var dir=th.getAttribute('data-dir')==='desc'?'asc':'desc';
        $$('th.sortable',table).forEach(function(o){o.removeAttribute('data-dir');});
        th.setAttribute('data-dir',dir);
        var rows=allRows.slice().sort(function(a,b){
          var x=a.cells[i]?a.cells[i].textContent.trim():'';
          var y=b.cells[i]?b.cells[i].textContent.trim():'';
          if(isNum){
            var d=num(x)-num(y);
            return dir==='asc'?d:-d;
          }
          var c=x.localeCompare(y,'zh-CN');
          return dir==='asc'?c:-c;
        });
        rows.forEach(function(tr){tbody.appendChild(tr);});
      });
    });

    if(colsBtn){
      colsBtn.addEventListener('click',function(){
        var on=table.classList.toggle('allcols');
        colsBtn.setAttribute('aria-pressed',on?'true':'false');
        colsBtn.textContent=on?colsBtn.getAttribute('data-core')||'只看核心列'
          :colsBtn.getAttribute('data-all')||colsBtn.textContent;
      });
      colsBtn.setAttribute('data-all',colsBtn.textContent);
      colsBtn.setAttribute('data-core','只看核心列');
    }

    /* 导出全量 CSV（带 BOM，Excel 直接打开不乱码） */
    if(exportBtn&&dataNode){
      exportBtn.addEventListener('click',function(){
        var data;
        try{data=JSON.parse(dataNode.textContent);}catch(err){return;}
        var lines=[data.columns.map(csvCell).join(',')];
        data.rows.forEach(function(row){
          lines.push(data.columns.map(function(_,i){return csvCell(row[i]);}).join(','));
        });
        var blob=new Blob(['\ufeff'+lines.join('\r\n')],{type:'text/csv;charset=utf-8'});
        var url=URL.createObjectURL(blob);
        var a=document.createElement('a');
        a.href=url;
        a.download=data.name||'异常线索.csv';
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        setTimeout(function(){URL.revokeObjectURL(url);},1000);
      });
    }
    if(printBtn){printBtn.addEventListener('click',function(){window.print();});}

    /* 抽屉：点一行，把这张凭证被标出的分录按借贷两栏还原 */
    var payload=null, byVoucher=null, colIndex={};
    if(dataNode){
      try{payload=JSON.parse(dataNode.textContent);}catch(err){payload=null;}
    }
    if(payload){
      payload.columns.forEach(function(name,i){colIndex[name]=i;});
      byVoucher={};
      payload.rows.forEach(function(row){
        var vid=String(row[colIndex['凭证编号']]||'');
        if(!byVoucher[vid]){byVoucher[vid]=[];}
        byVoucher[vid].push(row);
      });
    }
    function cellOf(row,name){
      var i=colIndex[name];
      return i===undefined?'':row[i];
    }

    openDrawer=function(vid){
      if(!drawer||!payload||!byVoucher){return;}
      var rows=byVoucher[vid]||[];
      if(!rows.length){return;}
      var first=rows[0];
      var titleEl=document.getElementById('drawer-title');
      var subEl=document.getElementById('drawer-sub');
      var body=document.getElementById('drawer-body');
      if(titleEl){titleEl.textContent=vid;}
      if(subEl){
        var bits=[cellOf(first,'制单日期'),cellOf(first,'业务群')].filter(Boolean);
        bits.push('命中 '+rows.length+' 行');
        subEl.textContent=bits.join(' · ');
      }

      /* 同一行可能被多条线索命中：按「科目 + 借贷金额 + 摘要」合并，原因收成集合 */
      var lines=[], seen={};
      rows.forEach(function(row){
        var key=[cellOf(row,'科目名称'),cellOf(row,'借方金额'),cellOf(row,'贷方金额'),
                 cellOf(row,'摘要')].join('|');
        var why=String(cellOf(row,'异常原因')||'');
        if(seen[key]){
          if(seen[key].why.indexOf(why)<0){seen[key].why.push(why);}
          return;
        }
        var line={subject:cellOf(row,'科目名称'),level:cellOf(row,'一级科目'),
                  debit:cellOf(row,'借方金额'),credit:cellOf(row,'贷方金额'),
                  summary:cellOf(row,'摘要'),why:why?[why]:[],row:row};
        seen[key]=line;
        lines.push(line);
      });

      var sumD=0, sumC=0;
      var rowsHtml=lines.map(function(line){
        sumD+=num(line.debit); sumC+=num(line.credit);
        var why=line.why.map(function(w){return '<span class="why">'+esc(w)+'</span>';}).join('');
        return '<tr><td>'+esc(line.subject||'（未填科目）')+why+'</td>'+
          '<td>'+esc(line.level)+'</td>'+
          '<td class="num">'+esc(money(line.debit))+'</td>'+
          '<td class="num">'+esc(money(line.credit))+'</td></tr>';
      }).join('');

      var metaFields=[['摘要',cellOf(first,'摘要')],['制单人',cellOf(first,'制单人')],
        ['审核人',cellOf(first,'审核人')],['记账人',cellOf(first,'记账人')],
        ['系统名',cellOf(first,'系统名')],['部门',cellOf(first,'部门名称')],
        ['会计分录特征',cellOf(first,'会计分录特征')]];
      var metaHtml=metaFields.filter(function(f){return String(f[1]||'').trim();})
        .map(function(f){return '<div><span>'+esc(f[0])+'</span><b>'+esc(f[1])+'</b></div>';}).join('');

      var reasons={}, order=[];
      rows.forEach(function(row){
        var why=String(cellOf(row,'异常原因')||'');
        if(!reasons[why]){
          reasons[why]={count:0,over:cellOf(row,'是否超过重要性水平'),
                        final:cellOf(row,'最终异常凭证'),ai:cellOf(row,'AI复核后修改')};
          order.push(why);
        }
        reasons[why].count++;
      });
      var leadsHtml=order.map(function(why){
        var info=reasons[why];
        return '<li><b>'+esc(why)+'</b>'+
          '<span class="badge '+(info.over==='是'?'warn':'mute')+'">超重要性 '+esc(info.over||'—')+'</span>'+
          '<span class="badge '+(info.final==='是'?'bad':'mute')+'">最终异常 '+esc(info.final||'—')+'</span>'+
          '<span class="count">'+info.count+' 行</span></li>';
      }).join('');

      var balanced=Math.abs(sumD-sumC)<0.01;
      var html='';
      if(metaHtml){html+='<div class="d-meta">'+metaHtml+'</div>';}
      var lineNote=(lines.length===rows.length)
        ? '命中分录（'+rows.length+' 行）'
        : '命中分录（'+rows.length+' 行，合并同一行的多条线索后 '+lines.length+' 行）';
      html+='<div class="d-sec">'+lineNote+'</div>'+
        '<table class="voucher"><thead><tr><th>科目 / 命中原因</th><th>一级科目</th>'+
        '<th class="num">借方</th><th class="num">贷方</th></tr></thead><tbody>'+rowsHtml+
        '</tbody><tfoot><tr><td colspan="2">命中行合计</td>'+
        '<td class="num">'+esc(money(sumD))+'</td>'+
        '<td class="num">'+esc(money(sumC))+'</td></tr></tfoot></table>'+
        '<div class="d-balance"><span class="badge '+(balanced?'ok':'mute')+'">'+
        (balanced?'✓ 命中行借贷相等':'命中行借贷不等')+'</span>'+
        '<span>只含被标出的行，合计不等于整张凭证的金额。</span></div>'+
        '<div class="d-sec">这张凭证命中的线索</div>'+
        '<ul class="d-leads">'+leadsHtml+'</ul>'+
        '<p class="d-note">报告数据里只有被标出的分录行，未标出的行不在其中；'+
        '一张凭证有多条线索时，任一条被 AI 改判就记「AI 改判=是」，'+
        '最终异常仍看有没有没被拒的达标线索。</p>';
      if(body){body.innerHTML=html;body.scrollTop=0;}
      drawer.classList.add('on');
      drawer.setAttribute('aria-hidden','false');
    };

    tbody.addEventListener('click',function(e){
      var tr=e.target.closest('tr');
      if(!tr||tr.hidden){return;}
      openDrawer(tr.getAttribute('data-vid'));
    });
  }

  function csvCell(value){
    var text=value==null?'':String(value);
    if(/[",\r\n]/.test(text)){return '"'+text.replace(/"/g,'""')+'"';}
    return text;
  }

  if(drawer){
    drawer.addEventListener('click',function(e){
      if(e.target.classList.contains('veil')||e.target.closest('.x')){closeDrawer();}
    });
  }
  document.addEventListener('keydown',function(e){
    if(e.key==='Escape'){closeDrawer();hideTip();}
    if(e.key==='/'&&document.activeElement!==search&&search){
      e.preventDefault();
      search.focus();
    }
  });
})();
