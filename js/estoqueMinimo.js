/* ==========================================================================
   FertGrow CMMS — Estoque Mínimo (aba dentro de Estoque)
   Lista de itens com estoque mínimo (importada da planilha "ESTOQUE MÍNIMO
   MANUTENÇÃO", aba "Listagem do Browse": Codigo, Descrição, Minimo...).
   O saldo atual NÃO é digitado aqui: vem do próprio Estoque do site
   (soma do Saldo Atual por código). Para atualizar o saldo basta colar a
   listagem do ERP (Produto, Armazém, Descrição, Saldo Atual...) no botão
   "Colar saldo atual" — isso atualiza o Estoque do site inteiro.
   Status igual ao da planilha: 1 = abaixo do mínimo · 2 = até 20% acima ·
   3 = OK.
   ========================================================================== */

let _minStatus = '';      // '' | '1' | '2' | '3'
let _minBusca = '';
let _minBuscaTimer = null;
let _minSelecionados = new Set(); // códigos marcados para Solicitação de Compra

const MIN_STATUS = {
  1: { label: 'Abaixo do mínimo', badge: 'danger' },
  2: { label: 'Atenção', badge: 'warning' },
  3: { label: 'OK', badge: 'success' },
};

function minNormCod(c) { return String(c == null ? '' : c).trim().toUpperCase(); }
function minNum(v) {
  if (typeof v === 'number') return v;
  let s = String(v == null ? '' : v).trim().replace(/[^\d,.\-]/g, '');
  if (!s) return 0;
  if (s.includes(',')) s = s.replace(/\./g, '').replace(',', '.');
  const n = parseFloat(s);
  return isNaN(n) ? 0 : n;
}
function minFmt(q) { return (Math.round((Number(q) || 0) * 100) / 100).toLocaleString('pt-BR'); }

// Saldo e custo por código a partir do Estoque do site.
function minIndiceEstoque() {
  const m = new Map();
  Store.all('estoque').forEach(e => {
    const k = minNormCod(e.codigo);
    if (!k) return;
    const x = m.get(k) || { saldo: 0, custo: 0, descricao: '', unidade: '' };
    x.saldo += Number(e.qtdAtual) || 0;
    if (!x.custo && e.custoUnitario) x.custo = Number(e.custoUnitario) || 0;
    if (!x.descricao && e.descricao) x.descricao = e.descricao;
    if (!x.unidade && e.unidade && e.unidade !== 'un') x.unidade = e.unidade;
    m.set(k, x);
  });
  return m;
}

function minDados() {
  const idx = minIndiceEstoque();
  const scMap = new Map(Store.all('solicitacoesCompra').map(s => [s.id, s]));
  const todos = Store.all('estoqueMinimo').map(it => {
    const e = idx.get(minNormCod(it.codigo));
    const saldo = e ? e.saldo : 0;
    const minimo = Number(it.minimo) || 0;
    const status = saldo < minimo ? 1 : saldo <= minimo * 1.2 ? 2 : 3;
    const custo = (e && e.custo) || Number(it.custo) || 0;
    const repor = status === 1 ? Math.ceil(minimo - saldo - 1e-9) : 0;
    const sc = it.solicitacaoId ? scMap.get(it.solicitacaoId) : null;
    return {
      ...it, saldo, minimo, status, custo, repor, valorRepor: repor * custo,
      noEstoque: !!e, pct: minimo ? saldo / minimo : 1,
      descricao: it.descricao || (e && e.descricao) || '',
      _sc: sc ? (sc.numeroSC ? `SC ${sc.numeroSC}` : `Solicitado ${App.fmtDate ? App.fmtDate(sc.data || sc.criadoEm || it.solicitadoEm) : ''}`) : '',
    };
  });
  const kpi = {
    total: todos.length,
    s1: todos.filter(i => i.status === 1).length,
    s2: todos.filter(i => i.status === 2).length,
    s3: todos.filter(i => i.status === 3).length,
    valorRepor: todos.reduce((s, i) => s + i.valorRepor, 0),
    foraEstoque: todos.filter(i => !i.noEstoque).length,
  };
  const q = _minBusca.trim().toLowerCase();
  let itens = todos;
  if (_minStatus) itens = itens.filter(i => String(i.status) === _minStatus);
  if (q) itens = itens.filter(i => [i.codigo, i.descricao, i.grupo].some(v => String(v || '').toLowerCase().includes(q)));
  itens.sort((a, b) => a.status - b.status || a.pct - b.pct || String(a.codigo).localeCompare(String(b.codigo)));
  return { todos, itens, kpi };
}

// ------------------------------------------------------------------ Render
function renderPaneMinimo() {
  const d = minDados();
  const cfg = Store.config || {};
  const saldoEm = cfg.estoqueSaldoEm ? `Saldo do Estoque atualizado em ${escapeHtml(cfg.estoqueSaldoEm)}` : 'Saldo puxado do Estoque do site';
  _minSelecionados.forEach(c => { if (!d.todos.some(i => i.codigo === c && i.repor > 0)) _minSelecionados.delete(c); });
  const nSel = _minSelecionados.size;

  if (!d.todos.length) {
    return `
      <div class="card" style="text-align:center;padding:36px 20px;">
        <div style="color:var(--text-muted);margin-bottom:10px;">${Icon('package', 34)}</div>
        <h3 style="margin:0 0 6px;">Nenhum item com estoque mínimo</h3>
        <p class="text-muted" style="font-size:13px;max-width:580px;margin:0 auto 16px;">
          Importe a planilha <strong>ESTOQUE MÍNIMO MANUTENÇÃO</strong> (aba "Listagem do Browse", colunas Codigo / Descrição / Minimo).
          O saldo atual vem do Estoque do site — para atualizar, use <strong>Colar saldo atual</strong>.
        </p>
        <button class="btn btn-primary" id="btnMinImportar">${Icon('upload', 15)} Importar planilha de estoque mínimo</button>
        <button class="btn" id="btnMinAdicionar">${Icon('plus', 15)} Adicionar item</button>
        <button class="btn" id="btnMinColar">${Icon('clipboard', 15)} Colar saldo atual</button>
      </div>`;
  }

  const kpiCard = (label, valor, sub, cor, filtro) => `
    <div class="kpi-card" ${filtro !== undefined ? `data-min-kpi="${filtro}" style="cursor:pointer;${_minStatus === filtro ? 'outline:2px solid var(--accent);' : ''}"` : ''}>
      <div class="kpi-label">${label}</div>
      <div class="kpi-value" style="font-size:22px;${cor ? `color:var(--${cor});` : ''}">${valor}</div>
      ${sub ? `<div class="text-muted" style="font-size:11.5px;margin-top:2px;">${sub}</div>` : ''}</div>`;
  const chip = (val, label) => `<button type="button" class="btn btn-sm ${_minStatus === val ? 'btn-primary' : ''}" data-min-status="${val}">${label}</button>`;
  const podeTodos = d.itens.filter(i => i.repor > 0);

  return `
    <div class="flex" style="justify-content:space-between;align-items:flex-start;gap:12px;flex-wrap:wrap;margin-bottom:14px;">
      <div>
        <div class="section-title" style="margin:0;">Estoque Mínimo</div>
        <div class="text-muted" style="font-size:12px;">${d.kpi.total} itens com mínimo · ${saldoEm}${d.kpi.foraEstoque ? ` · <span title="Códigos que não aparecem no Estoque do site — contam com saldo 0">${d.kpi.foraEstoque} fora do estoque do site</span>` : ''}</div>
      </div>
      <div class="flex" style="gap:8px;flex-wrap:wrap;">
        <button class="btn btn-sm btn-primary" id="btnMinColar" title="Cole a listagem de saldo do ERP — atualiza o Estoque do site">${Icon('clipboard', 14)} Colar saldo atual</button>
        <button class="btn btn-sm" id="btnMinAdicionar">${Icon('plus', 14)} Adicionar item</button>
        <button class="btn btn-sm" id="btnMinImportar">${Icon('upload', 14)} Importar mínimos</button>
        <button class="btn btn-sm" id="btnMinExportar">${Icon('download', 14)} Exportar Excel</button>
        <button class="btn btn-accent" id="btnMinSolicitar" ${nSel ? '' : 'disabled'}>${Icon('mail', 15)} Solicitar Compra${nSel ? ` (${nSel})` : ''}</button>
      </div>
    </div>

    <div class="grid grid-4" style="margin-bottom:16px;">
      ${kpiCard('Abaixo do mínimo', d.kpi.s1, `${App.fmtMoney(d.kpi.valorRepor)} para repor até o mínimo`, 'danger', '1')}
      ${kpiCard('Atenção (até 20% acima)', d.kpi.s2, 'perto do mínimo', 'warning', '2')}
      ${kpiCard('OK', d.kpi.s3, 'acima de 120% do mínimo', 'success', '3')}
      ${kpiCard('Itens com mínimo', d.kpi.total, 'clique num card para filtrar', '', '')}
    </div>

    <div class="flex" style="gap:12px;flex-wrap:wrap;align-items:center;margin-bottom:14px;">
      <div class="flex" style="gap:4px;flex-wrap:wrap;">
        ${chip('', 'Todos')}${chip('1', '1 · Abaixo')}${chip('2', '2 · Atenção')}${chip('3', '3 · OK')}
      </div>
      <div class="field" style="position:relative;width:320px;max-width:100%;margin:0;">
        <span style="position:absolute;left:11px;top:50%;transform:translateY(-50%);color:var(--text-muted);display:flex;">${Icon('search', 14)}</span>
        <input id="minBusca" placeholder="Buscar código, descrição, grupo..." value="${escapeHtml(_minBusca)}"
          style="width:100%;background:var(--surface-2);border:1px solid var(--border);border-radius:8px;padding:8px 12px 8px 34px;color:var(--text);font-size:13px;box-sizing:border-box;">
      </div>
    </div>

    <div class="table-wrap">
      <table>
        <thead><tr>
          <th style="width:34px;"><input type="checkbox" id="minSelAll" ${podeTodos.length && podeTodos.every(i => _minSelecionados.has(i.codigo)) ? 'checked' : ''} title="Marcar todos abaixo do mínimo"></th>
          <th>Código</th><th>Descrição</th><th>UN</th><th>Grupo</th>
          <th style="text-align:right;">Mínimo</th>
          <th style="text-align:right;">Saldo atual</th>
          <th style="width:110px;">% do mínimo</th>
          <th style="text-align:right;" title="Quanto falta para chegar ao mínimo">A repor</th>
          <th style="text-align:right;">C. Unit.</th>
          <th style="text-align:right;">Valor a repor</th>
          <th>Status</th><th>SC</th><th></th>
        </tr></thead>
        <tbody>
          ${d.itens.map(i => {
            const st = MIN_STATUS[i.status];
            const pct = Math.max(0, Math.min(1.5, i.pct));
            const sel = _minSelecionados.has(i.codigo);
            return `
            <tr class="${sel ? 'row-selected' : ''}">
              <td>${i.repor > 0 ? `<input type="checkbox" class="min-check" data-min-codigo="${escapeHtml(i.codigo)}" ${sel ? 'checked' : ''}>` : ''}</td>
              <td class="cell-tag">${escapeHtml(i.codigo)}</td>
              <td><strong>${escapeHtml(i.descricao || '—')}</strong>${i.noEstoque ? '' : ' <span class="badge badge-warning" title="Este código não está no Estoque do site — saldo considerado 0">fora do estoque</span>'}</td>
              <td>${escapeHtml(i.unidade || '')}</td>
              <td class="cell-tag">${escapeHtml(i.grupo || '')}</td>
              <td style="text-align:right;">
                <input type="number" min="0" step="any" class="min-qtd" data-min-id="${i.id}" value="${i.minimo}"
                  style="width:72px;text-align:right;background:var(--surface-2);border:1px solid var(--border);border-radius:6px;padding:4px 6px;color:var(--text);font-size:13px;" title="Mínimo — pode alterar"></td>
              <td style="text-align:right;"><strong style="color:var(--${st.badge});">${minFmt(i.saldo)}</strong></td>
              <td><div title="${Math.round(i.pct * 100)}% do mínimo" style="height:8px;border-radius:4px;background:var(--surface-2);overflow:hidden;position:relative;">
                <div style="position:absolute;left:0;top:0;bottom:0;width:${pct / 1.5 * 100}%;background:var(--${st.badge});"></div>
                <div style="position:absolute;left:${100 / 1.5}%;top:-2px;bottom:-2px;width:1px;background:var(--text-muted);"></div></div>
                <div class="text-muted" style="font-size:10.5px;margin-top:2px;">${Math.round(i.pct * 100)}%</div></td>
              <td style="text-align:right;">${i.repor ? `<strong style="color:var(--danger);">${minFmt(i.repor)}</strong>` : '<span class="text-muted">—</span>'}</td>
              <td style="text-align:right;">${i.custo ? App.fmtMoney(i.custo) : '—'}</td>
              <td style="text-align:right;">${i.valorRepor ? App.fmtMoney(i.valorRepor) : '—'}</td>
              <td><span class="badge badge-${st.badge}">${i.status} · ${st.label}</span></td>
              <td class="cell-tag" style="white-space:nowrap;">${escapeHtml(i._sc || '')}</td>
              <td><button class="btn btn-sm btn-danger" data-min-del="${i.id}" title="Tirar da lista de estoque mínimo">${Icon('trash', 12)}</button></td>
            </tr>`;
          }).join('') || `<tr><td colspan="14"><div class="empty">${Icon('search', 26)}<span>Nenhum item com esses filtros.</span></div></td></tr>`}
        </tbody>
      </table>
    </div>`;
}

// ----------------------------------------------------------------- Eventos
function ligarEventosMinimo() {
  const rerender = () => App.navigate('estoque', true);
  document.getElementById('btnMinImportar')?.addEventListener('click', abrirImportMinimo);
  document.getElementById('btnMinAdicionar')?.addEventListener('click', abrirFormMinimo);
  document.getElementById('btnMinColar')?.addEventListener('click', abrirColarSaldo);
  document.getElementById('btnMinExportar')?.addEventListener('click', exportarMinimoExcel);
  document.getElementById('btnMinSolicitar')?.addEventListener('click', solicitarCompraMinimo);
  document.querySelectorAll('[data-min-status]').forEach(b => b.addEventListener('click', () => { _minStatus = b.dataset.minStatus; rerender(); }));
  document.querySelectorAll('[data-min-kpi]').forEach(b => b.addEventListener('click', () => { _minStatus = _minStatus === b.dataset.minKpi ? '' : b.dataset.minKpi; rerender(); }));
  document.getElementById('minBusca')?.addEventListener('input', e => {
    _minBusca = e.target.value;
    clearTimeout(_minBuscaTimer);
    _minBuscaTimer = setTimeout(() => {
      rerender();
      const inp = document.getElementById('minBusca');
      if (inp) { inp.focus(); inp.selectionStart = inp.selectionEnd = inp.value.length; }
    }, 400);
  });
  document.querySelectorAll('.min-qtd').forEach(inp => inp.addEventListener('change', () => {
    const v = minNum(inp.value);
    if (v < 0) return;
    Store.update('estoqueMinimo', inp.dataset.minId, { minimo: v });
  }));
  document.querySelectorAll('[data-min-del]').forEach(b => b.addEventListener('click', () => {
    const it = Store.get('estoqueMinimo', b.dataset.minDel);
    if (!it) return;
    App.confirmAction(`Tirar <strong>${escapeHtml(it.codigo)}</strong> da lista de estoque mínimo? (o item continua no Estoque)`, () => {
      Store.remove('estoqueMinimo', it.id);
      App.toast('Item retirado do estoque mínimo.', 'success');
    });
  }));
  const atualizarBotao = () => {
    const btn = document.getElementById('btnMinSolicitar');
    if (!btn) return;
    const n = _minSelecionados.size;
    btn.disabled = !n;
    btn.innerHTML = `${Icon('mail', 15)} Solicitar Compra${n ? ` (${n})` : ''}`;
  };
  document.querySelectorAll('.min-check').forEach(cb => cb.addEventListener('change', e => {
    const c = e.target.dataset.minCodigo;
    if (e.target.checked) _minSelecionados.add(c); else _minSelecionados.delete(c);
    e.target.closest('tr').classList.toggle('row-selected', e.target.checked);
    atualizarBotao();
  }));
  document.getElementById('minSelAll')?.addEventListener('change', e => {
    document.querySelectorAll('.min-check').forEach(cb => {
      cb.checked = e.target.checked;
      if (e.target.checked) _minSelecionados.add(cb.dataset.minCodigo); else _minSelecionados.delete(cb.dataset.minCodigo);
      cb.closest('tr').classList.toggle('row-selected', e.target.checked);
    });
    atualizarBotao();
  });
}

// ------------------------------------------------------- Colar saldo atual
// Aceita o que vier do Ctrl+C no ERP ou no Excel (colunas separadas por TAB):
//  • com cabeçalho (Produto / Armazem / Descricao / Saldo Atual ...) — usa os nomes;
//  • sem cabeçalho na ordem da listagem do ERP (Produto, Armazém, Descrição, Saldo Atual, ...);
//  • ou só duas colunas: Código e Saldo.
function minLerColagem(texto) {
  const norm = s => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const linhas = String(texto || '').replace(/\r/g, '').split('\n').map(l => l.split('\t')).filter(c => c.some(x => x.trim()));
  if (!linhas.length) return { modo: '', rows: [] };
  const iCab = linhas.slice(0, 10).findIndex(c => c.some(x => ['produto', 'codigo'].includes(norm(x))) && c.some(x => /^(saldoatual|saldo)$/.test(norm(x))));
  const ERP = ['Produto', 'Armazem', 'Descricao', 'Saldo Atual', 'Sld.Atu.', 'C Unitario', 'C Unit.FIFO1', 'Grupo', 'Cod. Produto', 'Status Sld'];
  let cab, dados;
  if (iCab >= 0) {
    cab = linhas[iCab].map(x => x.trim());
    const nc = cab.map(norm);
    const ip = nc.findIndex(x => x === 'produto' || x === 'codigo');
    if (ip >= 0) cab[ip] = 'Produto';
    const is = nc.findIndex(x => x === 'saldoatual' || x === 'saldo');
    if (is >= 0) cab[is] = 'Saldo Atual';
    dados = linhas.slice(iCab + 1);
  } else {
    dados = linhas.filter(c => !/^listagem/i.test(c[0].trim()));
    const larg = Math.max(...dados.map(c => c.length));
    cab = larg <= 2 ? ['Produto', 'Saldo Atual'] : ERP;
  }
  const rows = dados.map(c => { const o = {}; cab.forEach((h, i) => { if (h) o[h] = (c[i] || '').trim(); }); return o; })
    .filter(o => o.Produto && !/^produto$/i.test(o.Produto));
  const temArmazem = cab.some(h => norm(h) === 'armazem');
  return { modo: temArmazem ? 'erp' : 'simples', rows };
}

function abrirColarSaldo() {
  App.openModal({
    title: 'Colar saldo atual',
    size: 'lg',
    body: `
      <p class="text-muted" style="font-size:12.5px;margin:0 0 10px;">
        No ERP (ou na aba <strong>SLD ATUAL</strong> da planilha), selecione a listagem de saldo — de preferência com o cabeçalho
        <strong>Produto · Armazem · Descricao · Saldo Atual…</strong> — copie (Ctrl+C) e cole aqui (Ctrl+V).
        Também serve só duas colunas: <strong>Código</strong> e <strong>Saldo</strong>.<br>
        Isso <strong>atualiza o Estoque do site</strong> (itens que já existem são atualizados, os novos são criados) e o Estoque Mínimo recalcula na hora.
      </p>
      <textarea id="minColagem" placeholder="Cole aqui (Ctrl+V)..." spellcheck="false"
        style="width:100%;height:240px;box-sizing:border-box;background:var(--surface-2);border:1px solid var(--border);border-radius:8px;padding:10px;color:var(--text);font-family:Consolas,monospace;font-size:12px;white-space:pre;"></textarea>
      <div id="minColagemInfo" class="text-muted" style="font-size:12.5px;margin-top:8px;"></div>`,
    footer: `<button class="btn" id="minColCancel">Cancelar</button><button class="btn btn-primary" id="minColOk" disabled>${Icon('check', 14)} Atualizar saldo</button>`,
  });
  const ta = document.getElementById('minColagem'), info = document.getElementById('minColagemInfo'), ok = document.getElementById('minColOk');
  ta.focus();
  let lido = { rows: [] };
  const analisar = () => {
    lido = minLerColagem(ta.value);
    const listaMin = new Set(Store.all('estoqueMinimo').map(i => minNormCod(i.codigo)));
    const cods = new Set(lido.rows.map(r => minNormCod(r.Produto)));
    const daLista = [...cods].filter(c => listaMin.has(c)).length;
    ok.disabled = !lido.rows.length;
    info.innerHTML = lido.rows.length
      ? `<strong>${lido.rows.length}</strong> linha(s) reconhecida(s) · ${cods.size} código(s) · <strong>${daLista}</strong> de ${listaMin.size} itens do estoque mínimo encontrados.
         ${lido.modo === 'simples' ? '<br>Formato simples (código + saldo): só o saldo é atualizado.' : ''}
         <br>Exemplo: ${escapeHtml(lido.rows[0].Produto)} → saldo ${escapeHtml(String(lido.rows[0]['Saldo Atual'] ?? ''))}`
      : (ta.value.trim() ? '<span style="color:var(--danger);">Não reconheci as colunas — copie com o cabeçalho (Produto, Saldo Atual).</span>' : '');
  };
  ta.addEventListener('input', analisar);
  ta.addEventListener('paste', () => setTimeout(analisar, 0));
  document.getElementById('minColCancel').onclick = App.closeModal;
  ok.onclick = () => {
    let r;
    if (lido.modo === 'erp') {
      r = Importacao.importarEstoque(lido.rows, false);
    } else {
      // Só código + saldo: atualiza o saldo do item existente (armazém 0006 primeiro) ou cria um novo.
      r = { novos: 0, atualizados: 0 };
      const porCod = new Map();
      Store.all('estoque').forEach(e => { const k = minNormCod(e.codigo); const a = porCod.get(k); if (!a || (e.armazem === '0006' && a.armazem !== '0006')) porCod.set(k, e); });
      lido.rows.forEach(row => {
        const k = minNormCod(row.Produto), saldo = minNum(row['Saldo Atual']);
        const e = porCod.get(k);
        if (e) { e.qtdAtual = saldo; r.atualizados++; }
        else { const novo = Store.addSilent('estoque', { codigo: row.Produto.trim(), armazem: '0006', descricao: row.Produto.trim(), unidade: 'un', qtdAtual: saldo, custoUnitario: 0 }); porCod.set(k, novo); r.novos++; }
      });
      Store.config = { ...Store.config, estoqueSaldoEm: new Date().toLocaleString('pt-BR') };
    }
    App.closeModal();
    App.toast(`Saldo atualizado: ${r.atualizados} item(ns) atualizado(s), ${r.novos} novo(s).`, 'success');
  };
}

// ------------------------------------------------------- Importar mínimos
function abrirImportMinimo() {
  App.openModal({
    title: 'Importar planilha de estoque mínimo',
    body: `
      <p class="text-muted" style="font-size:12.5px;margin:0 0 10px;">
        Planilha com as colunas <strong>Codigo</strong> e <strong>Minimo</strong> (e, se tiver, Descrição, Unidade, C Unitario, Grupo) —
        ex.: aba <strong>Listagem do Browse</strong> da "ESTOQUE MÍNIMO MANUTENÇÃO". Só entram linhas com mínimo maior que zero.
        Códigos que já estão na lista têm o mínimo atualizado.
      </p>
      <input type="file" id="minArquivo" accept=".xlsx,.xls,.xlsm,.csv">
      <div class="field" style="margin-top:10px;"><label>Aba</label><select id="minAba" disabled
        style="width:100%;background:var(--surface-2);border:1px solid var(--border);border-radius:8px;padding:8px 10px;color:var(--text);font-size:13px;"></select></div>
      <div id="minImpInfo" class="text-muted" style="font-size:12.5px;margin-top:8px;"></div>`,
    footer: `<button class="btn" id="minImpCancel">Cancelar</button><button class="btn btn-primary" id="minImpOk" disabled>${Icon('upload', 14)} Importar</button>`,
  });
  let wb = null, itens = [];
  const info = document.getElementById('minImpInfo'), sel = document.getElementById('minAba'), ok = document.getElementById('minImpOk');
  const norm = s => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const lerAba = nome => {
    const aoa = XLSX.utils.sheet_to_json(wb.Sheets[nome], { header: 1, defval: '' });
    const iCab = aoa.slice(0, 15).findIndex(r => r.some(c => norm(c) === 'codigo') && r.some(c => norm(c).startsWith('minim')));
    if (iCab < 0) return null;
    const cab = aoa[iCab].map(norm);
    const col = (...nomes) => cab.findIndex(c => nomes.some(n => c === n || c.startsWith(n)));
    const c = { cod: col('codigo'), desc: col('descricao', 'materialdeestoque', 'material'), min: col('minimo'), un: col('unidade'), custo: col('cunitario', 'custo'), grupo: col('grupo') };
    const vistos = new Map();
    aoa.slice(iCab + 1).forEach(r => {
      const codigo = minNormCod(r[c.cod]);
      const minimo = minNum(r[c.min]);
      if (!codigo || !(minimo > 0)) return;
      vistos.set(codigo, {
        codigo, minimo,
        descricao: c.desc >= 0 ? String(r[c.desc] || '').trim() : '',
        unidade: c.un >= 0 ? String(r[c.un] || '').trim().toUpperCase() : '',
        custo: c.custo >= 0 ? minNum(r[c.custo]) : 0,
        grupo: c.grupo >= 0 ? String(r[c.grupo] || '').trim() : '',
      });
    });
    return [...vistos.values()];
  };
  const mostrar = () => {
    itens = lerAba(sel.value) || [];
    ok.disabled = !itens.length;
    const ja = new Set(Store.all('estoqueMinimo').map(i => minNormCod(i.codigo)));
    info.innerHTML = itens.length
      ? `<strong>${itens.length}</strong> item(ns) com mínimo · ${itens.filter(i => ja.has(i.codigo)).length} já na lista (mínimo será atualizado) · ${itens.filter(i => !ja.has(i.codigo)).length} novo(s).`
      : '<span style="color:var(--danger);">Esta aba não tem as colunas Codigo e Minimo.</span>';
  };
  document.getElementById('minArquivo').addEventListener('change', e => {
    const f = e.target.files[0]; if (!f) return;
    const rd = new FileReader();
    rd.onload = () => {
      try { wb = XLSX.read(new Uint8Array(rd.result), { type: 'array' }); }
      catch (err) { App.toast('Não consegui ler o arquivo.', 'danger'); return; }
      const validas = wb.SheetNames.map(n => ({ n, itens: lerAba(n) })).filter(x => x.itens);
      if (!validas.length) { info.innerHTML = '<span style="color:var(--danger);">Nenhuma aba com as colunas Codigo e Minimo.</span>'; return; }
      validas.sort((a, b) => b.itens.length - a.itens.length);
      sel.innerHTML = validas.map(x => `<option value="${escapeHtml(x.n)}">${escapeHtml(x.n)} (${x.itens.length} itens)</option>`).join('');
      sel.disabled = false;
      mostrar();
    };
    rd.readAsArrayBuffer(f);
  });
  sel.addEventListener('change', mostrar);
  document.getElementById('minImpCancel').onclick = App.closeModal;
  ok.onclick = () => {
    const porCod = new Map(Store.all('estoqueMinimo').map(i => [minNormCod(i.codigo), i]));
    let novos = 0, atual = 0;
    itens.forEach(it => {
      const ex = porCod.get(it.codigo);
      if (ex) { Object.assign(ex, { minimo: it.minimo, descricao: it.descricao || ex.descricao, unidade: it.unidade || ex.unidade, custo: it.custo || ex.custo, grupo: it.grupo || ex.grupo }); atual++; }
      else { Store.addSilent('estoqueMinimo', { ...it }); novos++; }
    });
    Store.persist();
    App.closeModal();
    App.toast(`Estoque mínimo: ${novos} item(ns) novo(s), ${atual} atualizado(s).`, 'success');
  };
}

// --------------------------------------------------------- Adicionar item
function abrirFormMinimo() {
  const idx = minIndiceEstoque();
  const cods = [...new Set(Store.all('estoque').map(e => e.codigo).filter(Boolean))].slice(0, 6000);
  const est = 'width:100%;box-sizing:border-box;background:var(--surface-2);border:1px solid var(--border);border-radius:8px;padding:8px 10px;color:var(--text);font-size:13px;';
  App.openModal({
    title: 'Adicionar item ao estoque mínimo',
    body: `
      <div class="field"><label>Código</label><input id="minCod" list="minCodLista" style="${est}" placeholder="ex.: MC6510">
        <datalist id="minCodLista">${cods.map(c => `<option value="${escapeHtml(c)}">${escapeHtml(idx.get(minNormCod(c))?.descricao || '')}</option>`).join('')}</datalist></div>
      <div id="minCodInfo" class="text-muted" style="font-size:12px;margin:-4px 0 8px;"></div>
      <div class="field"><label>Descrição</label><input id="minDesc" style="${est}"></div>
      <div class="grid grid-2" style="gap:10px;">
        <div class="field"><label>Mínimo</label><input id="minMin" type="number" min="0" step="any" style="${est}"></div>
        <div class="field"><label>Unidade</label><input id="minUn" style="${est}" placeholder="UN"></div>
      </div>`,
    footer: `<button class="btn" id="minAddCancel">Cancelar</button><button class="btn btn-primary" id="minAddOk">${Icon('check', 14)} Salvar</button>`,
  });
  const $ = id => document.getElementById(id);
  $('minCod').focus();
  $('minCod').addEventListener('change', () => {
    const e = idx.get(minNormCod($('minCod').value));
    $('minCodInfo').innerHTML = e ? `No estoque do site: saldo <strong>${minFmt(e.saldo)}</strong>` : 'Código não encontrado no Estoque do site (saldo será 0).';
    if (e && !$('minDesc').value) $('minDesc').value = e.descricao || '';
    const ja = Store.all('estoqueMinimo').find(i => minNormCod(i.codigo) === minNormCod($('minCod').value));
    if (ja) { $('minCodInfo').innerHTML += ` · <strong style="color:var(--warning);">já está na lista (mínimo ${minFmt(ja.minimo)}) — salvar atualiza o mínimo.</strong>`; }
  });
  $('minAddCancel').onclick = App.closeModal;
  $('minAddOk').onclick = () => {
    const codigo = minNormCod($('minCod').value), minimo = minNum($('minMin').value);
    if (!codigo) { App.toast('Informe o código.', 'danger'); return; }
    if (!(minimo > 0)) { App.toast('Informe o mínimo.', 'danger'); return; }
    const ja = Store.all('estoqueMinimo').find(i => minNormCod(i.codigo) === codigo);
    const dados = { codigo, minimo, descricao: $('minDesc').value.trim(), unidade: $('minUn').value.trim().toUpperCase() };
    if (ja) Store.update('estoqueMinimo', ja.id, dados); else Store.add('estoqueMinimo', dados);
    App.closeModal();
    App.toast(ja ? 'Mínimo atualizado.' : 'Item adicionado.', 'success');
  };
}

// ------------------------------------------------------ Solicitar / Excel
function solicitarCompraMinimo() {
  const d = minDados();
  const itens = d.todos.filter(i => _minSelecionados.has(i.codigo) && i.repor > 0);
  if (!itens.length) { App.toast('Nenhum item abaixo do mínimo selecionado.', 'danger'); return; }
  abrirModalSolicitacaoCompra([], {
    linhasPreparadas: itens.map(i => ({ id: i.codigo, codigo: i.codigo, descricao: i.descricao || i.codigo, unidade: (i.unidade || 'UN').toUpperCase(), qtde: String(i.repor) })),
    aoConcluir: codigos => codigos.forEach(c => _minSelecionados.delete(c)),
    aoRegistrar: (sc, codigos) => {
      const set = new Set(codigos);
      const agora = new Date().toISOString();
      Store.all('estoqueMinimo').forEach(i => { if (set.has(i.codigo)) { i.solicitacaoId = sc.id; i.solicitadoEm = agora; } });
      Store.persist();
    },
  });
}

function exportarMinimoExcel() {
  const d = minDados();
  const rows = d.itens.map(i => ({
    'Código': i.codigo, 'Descrição': i.descricao, 'UN': i.unidade, 'Grupo': i.grupo,
    'Mínimo': i.minimo, 'Saldo atual': i.saldo, '% do mínimo': Math.round(i.pct * 100),
    'A repor': i.repor, 'C. Unitário': i.custo, 'Valor a repor': Math.round(i.valorRepor * 100) / 100,
    'Status': i.status, 'Situação': MIN_STATUS[i.status].label, 'SC': i._sc, 'No estoque do site': i.noEstoque ? 'Sim' : 'Não',
  }));
  const ws = XLSX.utils.json_to_sheet(rows);
  ws['!cols'] = [12, 46, 6, 8, 9, 11, 11, 9, 12, 13, 7, 17, 16, 10].map(w => ({ wch: w }));
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'Estoque Mínimo');
  XLSX.writeFile(wb, `estoque-minimo-${new Date().toISOString().slice(0, 10)}.xlsx`);
}
