/* ==========================================================================
   FertGrow CMMS — Parada de Manutenção (aba dentro de Estoque)
   Importa a planilha de escopo da parada (abas "ESCOPO P01", "ESCOPO P02",
   "ESCOPO P03", "ESCOPO DES"...) e consolida os materiais por CÓDIGO: o mesmo
   material aparece em vários setores/equipamentos, mas a compra é uma só.
   Cada linha do escopo vira um registro em db.paradaEscopo; a visão
   "Consolidado" soma por código (com a quebra por setor), cruza com o saldo do
   Estoque e permite gerar a Solicitação de Compra (mesmo modal/e-mail da aba
   Itens) só com o que ainda está pendente. O nº de SC que vem na planilha é IGNORADO (decisão do usuário, 2026-12-21):
   só conta o que foi solicitado por esta aba,
   ou foi solicitado por aqui, não entra de novo na sugestão.
   ========================================================================== */

let _parSetor = '';                 // '' = todos os setores
let _parModo = 'consolidado';       // 'consolidado' | 'detalhado'
let _parStatus = '';                // '' | 'Sem SC' | 'Parcial' | 'Solicitado' | 'Com SC'
let _parBusca = '';
let _parBuscaTimer = null;
let _parDescontarSaldo = false;     // sugestão de compra desconta o saldo atual do Estoque
let _parSelecionados = new Set();   // códigos marcados para solicitar
let _parAbertos = new Set();        // códigos com a lista de equipamentos expandida

// Quantidade "A solicitar" ajustada à mão, por setor visível + código (fica
// salva no banco até virar Solicitação de Compra). '*' = todos os setores.
function parChaveAjuste(codigo) { return `${_parSetor || '*'}|${codigo}`; }
function parAjustes() { return Store.config.paradaAjustes || {}; }
function parSalvarAjuste(codigos, valor) {
  const aj = { ...parAjustes() };
  codigos.forEach(c => { if (valor === null) delete aj[parChaveAjuste(c)]; else aj[parChaveAjuste(c)] = valor; });
  Store.config = { ...Store.config, paradaAjustes: aj };
}

const PAR_STATUS_BADGE = { 'Sem SC': 'danger', 'Parcial': 'warning', 'Solicitado': 'info', 'Com SC': 'success' };
const PAR_LIMITE_DETALHADO = 400;

// ---------------------------------------------------------------- Cálculos
// SC "efetiva" de uma linha: a que veio na planilha ou, se foi solicitada
// pelo CMMS, o nº informado depois na aba Solicitações de Compra.
function parSCdaLinha(l, scMap) {
  if (l.solicitacaoId) { const s = scMap.get(l.solicitacaoId); if (s?.numeroSC) return String(s.numeroSC); }
  return '';
}
function parStatusLinha(l, scMap) {
  if (parSCdaLinha(l, scMap)) return 'Com SC';
  if (l.solicitacaoId && scMap.has(l.solicitacaoId)) return 'Solicitado';
  return 'Sem SC';
}
function parUnidadeInteira(un) { return /^(UND?|UN|PC|PÇ|PCS|PAR|JG|CJ|X)$/i.test(un || ''); }
function parArred(q, un) { return parUnidadeInteira(un) ? Math.ceil(q - 1e-9) : Math.round(q * 100) / 100; }
function parFmtQtd(q) { return (Math.round(q * 100) / 100).toLocaleString('pt-BR'); }

function parSaldoPorCodigo() {
  const m = new Map();
  Store.all('estoque').forEach(e => { if (e.codigo) m.set(e.codigo, (m.get(e.codigo) || 0) + (Number(e.qtdAtual) || 0)); });
  return m;
}

function parDados() {
  const todas = Store.all('paradaEscopo');
  const scMap = new Map(Store.all('solicitacoesCompra').map(s => [s.id, s]));
  const setores = [...new Set(todas.map(l => l.setor))].sort();
  const busca = _parBusca.trim().toLowerCase();
  const linhas = todas
    .filter(l => !_parSetor || l.setor === _parSetor)
    .map(l => ({ ...l, _sc: parSCdaLinha(l, scMap), _status: parStatusLinha(l, scMap) }));

  const saldo = parSaldoPorCodigo();
  const porCodigo = new Map();
  linhas.forEach(l => {
    let g = porCodigo.get(l.codigo);
    if (!g) {
      g = { codigo: l.codigo, descricao: l.descricao, unidade: l.unidade, valorUnit: 0, porSetor: {}, total: 0, pendente: 0, solicitado: 0, comSC: 0, scs: new Set(), linhas: [], equipamentos: new Set() };
      porCodigo.set(l.codigo, g);
    }
    g.porSetor[l.setor] = (g.porSetor[l.setor] || 0) + l.qtde;
    g.total += l.qtde;
    if (l.valorUnit) g.valorUnit = l.valorUnit;
    if (l._status === 'Sem SC') g.pendente += l.qtde;
    else if (l._status === 'Solicitado') g.solicitado += l.qtde;
    else g.comSC += l.qtde;
    if (l._sc) g.scs.add(l._sc);
    if (l.equipamento) g.equipamentos.add(l.equipamento);
    g.linhas.push(l);
  });
  porCodigo.forEach(g => {
    g.saldo = saldo.get(g.codigo) || 0;
    const base = _parDescontarSaldo ? Math.max(0, g.pendente - g.saldo) : g.pendente;
    g.sugestaoCalc = base > 0 ? parArred(base, g.unidade) : 0;
    const aj = parAjustes()[parChaveAjuste(g.codigo)];
    g.ajustado = aj !== undefined && aj !== null;
    g.sugestao = g.ajustado ? Number(aj) : g.sugestaoCalc;
    g.valorTotal = g.total * (g.valorUnit || 0);
    g.valorPendente = g.sugestao * (g.valorUnit || 0);
    g.status = g.pendente === 0 ? (g.solicitado > 0 ? 'Solicitado' : 'Com SC')
      : (g.pendente < g.total - 1e-9 ? 'Parcial' : 'Sem SC');
  });

  let grupos = [...porCodigo.values()];
  let linhasFiltradas = linhas;
  if (busca) {
    const bate = (o) => [o.codigo, o.descricao, o.equipamento, o.tarefa, o.atividade].some(v => String(v || '').toLowerCase().includes(busca));
    grupos = grupos.filter(g => bate(g) || [...g.equipamentos].some(e => e.toLowerCase().includes(busca)));
    linhasFiltradas = linhasFiltradas.filter(bate);
  }
  if (_parStatus) {
    grupos = grupos.filter(g => g.status === _parStatus);
    linhasFiltradas = linhasFiltradas.filter(l => _parStatus === 'Parcial' ? porCodigo.get(l.codigo)?.status === 'Parcial' : l._status === _parStatus);
  }
  grupos.sort((a, b) => (b.status === 'Sem SC') - (a.status === 'Sem SC') || (b.pendente * (b.valorUnit || 0)) - (a.pendente * (a.valorUnit || 0)) || a.codigo.localeCompare(b.codigo));

  const todosGrupos = [...porCodigo.values()];
  const kpi = {
    codigos: todosGrupos.length,
    linhas: linhas.length,
    valorTotal: todosGrupos.reduce((s, g) => s + g.valorTotal, 0),
    valorPendente: todosGrupos.reduce((s, g) => s + g.valorPendente, 0),
    pendentes: todosGrupos.filter(g => g.pendente > 0).length,
    solicitados: todosGrupos.filter(g => g.status === 'Solicitado').length,
    comSC: todosGrupos.filter(g => g.status === 'Com SC').length,
  };
  return { todas, setores, grupos, linhasFiltradas, porCodigo, kpi };
}

// ------------------------------------------------------------------ Render
function renderPaneParada() {
  const d = parDados();
  const cfg = Store.config.paradaImport || null;
  const codigosValidos = new Set(d.grupos.filter(g => g.sugestao > 0).map(g => g.codigo));
  _parSelecionados.forEach(c => { if (!d.porCodigo.has(c)) _parSelecionados.delete(c); });

  if (!d.todas.length) {
    return `
      <div class="card" style="text-align:center;padding:36px 20px;">
        <div style="color:var(--text-muted);margin-bottom:10px;">${Icon('package', 34)}</div>
        <h3 style="margin:0 0 6px;">Nenhum escopo de parada importado</h3>
        <p class="text-muted" style="font-size:13px;max-width:560px;margin:0 auto 16px;">
          Importe a planilha da parada (abas <strong>ESCOPO P01</strong>, <strong>ESCOPO P02</strong>, <strong>ESCOPO DES</strong>...).
          Os materiais de todos os setores são somados por código, cruzados com o saldo do estoque e ficam prontos para virar Solicitação de Compra.
        </p>
        <button class="btn btn-primary" id="btnParImportar">${Icon('upload', 15)} Importar escopo da parada</button>
        <button class="btn" id="btnParAdicionar">${Icon('plus', 15)} Adicionar material manualmente</button>
      </div>`;
  }

  const chip = (val, label, ativo, attr) => `<button type="button" class="btn btn-sm ${ativo ? 'btn-primary' : ''}" ${attr}="${escapeHtml(val)}">${label}</button>`;
  const setorCols = _parSetor ? [_parSetor] : d.setores;
  const nSel = _parSelecionados.size;

  const kpiCard = (label, valor, sub, cor) => `
    <div class="kpi-card"><div class="kpi-label">${label}</div>
      <div class="kpi-value" style="font-size:22px;${cor ? `color:var(--${cor});` : ''}">${valor}</div>
      ${sub ? `<div class="text-muted" style="font-size:11.5px;margin-top:2px;">${sub}</div>` : ''}</div>`;

  return `
    <div class="flex" style="justify-content:space-between;align-items:flex-start;gap:12px;flex-wrap:wrap;margin-bottom:14px;">
      <div>
        <div class="section-title" style="margin:0;">${escapeHtml(cfg?.nome || 'Parada de Manutenção')}</div>
        <div class="text-muted" style="font-size:12px;">${cfg ? `Importado de "${escapeHtml(cfg.arquivo || '')}" em ${escapeHtml(cfg.data || '')} · ` : ''}${d.todas.length} linhas de escopo em ${d.setores.length} setor(es)</div>
      </div>
      <div class="flex" style="gap:8px;flex-wrap:wrap;">
        <button class="btn btn-sm btn-primary" id="btnParAdicionar">${Icon('plus', 14)} Adicionar material</button>
        <button class="btn btn-sm" id="btnParImportar">${Icon('upload', 14)} Reimportar escopo</button>
        <button class="btn btn-sm" id="btnParExportar">${Icon('download', 14)} Exportar Excel</button>
        <button class="btn btn-sm btn-danger" id="btnParLimpar" title="Apaga o escopo importado">${Icon('trash', 14)}</button>
        <button class="btn btn-accent" id="btnParSolicitar" ${nSel ? '' : 'disabled'}>${Icon('mail', 15)} Solicitar Compra${nSel ? ` (${nSel})` : ''}</button>
      </div>
    </div>

    <div class="grid grid-4" style="margin-bottom:16px;">
      ${kpiCard('Códigos únicos', d.kpi.codigos, `${d.kpi.linhas} linhas no escopo${_parSetor ? ` de ${escapeHtml(_parSetor)}` : ''}`)}
      ${kpiCard('Sem SC / parcial', d.kpi.pendentes, `${App.fmtMoney(d.kpi.valorPendente)} a solicitar`, d.kpi.pendentes ? 'danger' : 'success')}
      ${kpiCard('Solicitados', d.kpi.solicitados, 'aguardando nº da SC', 'info')}
      ${kpiCard('Com SC', d.kpi.comSC, `valor total do escopo ${App.fmtMoney(d.kpi.valorTotal)}`, 'success')}
    </div>

    <div class="flex" style="gap:14px;flex-wrap:wrap;align-items:center;margin-bottom:12px;">
      <div class="flex" style="gap:4px;flex-wrap:wrap;">
        ${chip('', 'Todos os setores', !_parSetor, 'data-par-setor')}
        ${d.setores.map(s => chip(s, escapeHtml(s), _parSetor === s, 'data-par-setor')).join('')}
      </div>
      <div class="flex" style="gap:4px;">
        ${chip('consolidado', 'Consolidado por código', _parModo === 'consolidado', 'data-par-modo')}
        ${chip('detalhado', 'Detalhado por equipamento', _parModo === 'detalhado', 'data-par-modo')}
      </div>
    </div>
    <div class="flex" style="gap:12px;flex-wrap:wrap;align-items:center;margin-bottom:14px;">
      <div class="field" style="position:relative;width:320px;max-width:100%;margin:0;">
        <span style="position:absolute;left:11px;top:50%;transform:translateY(-50%);color:var(--text-muted);display:flex;">${Icon('search', 14)}</span>
        <input id="parBusca" placeholder="Buscar código, material, equipamento..." value="${escapeHtml(_parBusca)}"
          style="width:100%;background:var(--surface-2);border:1px solid var(--border);border-radius:8px;padding:8px 12px 8px 34px;color:var(--text);font-size:13px;box-sizing:border-box;">
      </div>
      <select id="parStatus" style="background:var(--surface-2);border:1px solid var(--border);border-radius:8px;padding:8px 10px;color:var(--text);font-size:13px;">
        <option value="">Todos os status</option>
        ${Object.keys(PAR_STATUS_BADGE).map(s => `<option ${_parStatus === s ? 'selected' : ''}>${s}</option>`).join('')}
      </select>
      ${_parModo === 'consolidado' ? `<label class="flex" style="gap:6px;align-items:center;font-size:12.5px;cursor:pointer;">
        <input type="checkbox" id="parDescontar" ${_parDescontarSaldo ? 'checked' : ''}> Descontar saldo do estoque na sugestão
      </label>` : ''}
    </div>

    ${_parModo === 'consolidado' ? `
    <div class="table-wrap">
      <table>
        <thead><tr>
          <th style="width:34px;"><input type="checkbox" id="parSelAll" ${codigosValidos.size && [...codigosValidos].every(c => _parSelecionados.has(c)) ? 'checked' : ''} title="Marcar todos com quantidade a solicitar"></th>
          <th>Código</th><th>Material</th><th>UN</th>
          ${setorCols.map(s => `<th style="text-align:right;">${escapeHtml(s)}</th>`).join('')}
          <th style="text-align:right;">Total</th>
          <th style="text-align:right;">Saldo Est.</th>
          <th style="text-align:right;" title="Quantidade ainda sem SC${_parDescontarSaldo ? ', descontando o saldo em estoque' : ''} (arredondada para cima em unidades inteiras)">A solicitar</th>
          <th style="text-align:right;">Valor Unit.</th>
          <th style="text-align:right;">Valor a solicitar</th>
          <th>SC</th><th>Status</th>
        </tr></thead>
        <tbody>
          ${d.grupos.map(g => {
            const podeSel = g.sugestao > 0;
            const aberto = _parAbertos.has(g.codigo);
            const nCols = setorCols.length + 11;
            const sel = _parSelecionados.has(g.codigo);
            return `
            <tr class="${sel ? 'row-selected' : ''}">
              <td>${podeSel ? `<input type="checkbox" class="par-check" data-par-codigo="${escapeHtml(g.codigo)}" ${sel ? 'checked' : ''}>` : ''}</td>
              <td class="cell-tag">${escapeHtml(g.codigo)}</td>
              <td><strong>${escapeHtml(g.descricao)}</strong>
                <button type="button" class="btn btn-sm" data-par-abrir="${escapeHtml(g.codigo)}" style="margin-top:4px;padding:2px 8px;font-size:11px;" title="Ver para quais equipamentos vai este material">
                  ${aberto ? '▾' : '▸'} ${g.equipamentos.size} equipamento(s) · ${g.linhas.length} linha(s)</button></td>
              <td>${escapeHtml(g.unidade)}</td>
              ${setorCols.map(s => `<td style="text-align:right;">${g.porSetor[s] ? parFmtQtd(g.porSetor[s]) : '<span class="text-muted">—</span>'}</td>`).join('')}
              <td style="text-align:right;"><strong>${parFmtQtd(g.total)}</strong></td>
              <td style="text-align:right;">${g.saldo > 0 ? `<span class="badge badge-success">${parFmtQtd(g.saldo)}</span>` : '<span class="text-muted">0</span>'}</td>
              <td style="text-align:right;white-space:nowrap;">
                <input type="number" min="0" step="any" class="par-qtd-input" data-par-qtd="${escapeHtml(g.codigo)}" value="${g.sugestao || ''}" placeholder="0"
                  title="Quantidade a pedir — pode alterar. Calculado: ${parFmtQtd(g.sugestaoCalc)}"
                  style="width:84px;text-align:right;background:var(--surface-2);border:1px solid ${g.ajustado ? 'var(--warning)' : 'var(--border)'};border-radius:6px;padding:5px 7px;color:${g.sugestao > 0 ? 'var(--danger)' : 'var(--text)'};font-weight:700;font-size:13px;">
                ${g.ajustado ? `<div style="font-size:10.5px;margin-top:2px;"><span class="text-muted">calc. ${parFmtQtd(g.sugestaoCalc)}</span> <a href="#" data-par-reset="${escapeHtml(g.codigo)}" title="Voltar para a quantidade calculada">↺</a></div>` : ''}
              </td>
              <td style="text-align:right;">${g.valorUnit ? App.fmtMoney(g.valorUnit) : '—'}</td>
              <td style="text-align:right;">${g.valorPendente ? App.fmtMoney(g.valorPendente) : '—'}</td>
              <td class="cell-tag" style="white-space:nowrap;">${[...g.scs].map(escapeHtml).join(', ') || '—'}</td>
              <td><span class="badge badge-${PAR_STATUS_BADGE[g.status]}">${g.status}</span></td>
            </tr>
            ${aberto ? `<tr><td></td><td colspan="${nCols - 1}" style="background:var(--surface-2);padding:10px 14px;">
              <table style="width:100%;font-size:12.5px;">
                <thead><tr><th>Setor</th><th>Equipamento</th><th>Item</th><th>Atividade / Tarefa</th><th style="text-align:right;">Qtde</th><th>SC</th><th>Status</th><th></th></tr></thead>
                <tbody>${[...g.linhas].sort((a, b) => a.setor.localeCompare(b.setor) || String(a.item).localeCompare(String(b.item), 'pt-BR', { numeric: true })).map(l => `
                  <tr>
                    <td class="cell-tag">${escapeHtml(l.setor)}</td>
                    <td><strong>${escapeHtml(l.equipamento || '—')}</strong></td>
                    <td>${escapeHtml(l.item || '')}</td>
                    <td>${escapeHtml(l.atividade || '')}${l.tarefa && l.tarefa !== l.atividade ? `<div class="text-muted" style="font-size:11px;">${escapeHtml(l.tarefa)}</div>` : ''}</td>
                    <td style="text-align:right;">${parFmtQtd(l.qtde)} ${escapeHtml(l.unidade)}</td>
                    <td class="cell-tag">${escapeHtml(l._sc || '—')}</td>
                    <td><span class="badge badge-${PAR_STATUS_BADGE[l._status]}">${l._status}</span></td>
                    <td style="white-space:nowrap;">${l.manual ? '<span class="badge badge-accent" title="Adicionado manualmente" style="margin-right:4px;">manual</span>' : ''}<button class="btn btn-sm" data-par-edit="${l.id}" title="Editar">${Icon('edit', 12)}</button> <button class="btn btn-sm btn-danger" data-par-del="${l.id}" title="Excluir linha">${Icon('trash', 12)}</button></td>
                  </tr>`).join('')}</tbody>
              </table></td></tr>` : ''}`;
          }).join('') || `<tr><td colspan="${setorCols.length + 11}"><div class="empty">${Icon('search', 26)}<span>Nenhum material corresponde aos filtros.</span></div></td></tr>`}
        </tbody>
      </table>
    </div>` : `
    <div class="table-wrap">
      <table>
        <thead><tr>
          <th>Setor</th><th>Equipamento</th><th>Item</th><th>Tarefa</th>
          <th style="text-align:right;">Qtde</th><th>UN</th><th>Código</th><th>Material</th>
          <th style="text-align:right;">Valor Total</th><th>SC</th><th>Status</th><th></th>
        </tr></thead>
        <tbody>
          ${d.linhasFiltradas.slice(0, PAR_LIMITE_DETALHADO).map(l => `
            <tr>
              <td class="cell-tag">${escapeHtml(l.setor)}</td>
              <td>${escapeHtml(l.equipamento || '—')}</td>
              <td>${escapeHtml(l.item || '')}</td>
              <td>${escapeHtml(l.tarefa || l.atividade || '—')}</td>
              <td style="text-align:right;">${parFmtQtd(l.qtde)}</td>
              <td>${escapeHtml(l.unidade)}</td>
              <td class="cell-tag">${escapeHtml(l.codigo)}</td>
              <td><strong>${escapeHtml(l.descricao)}</strong></td>
              <td style="text-align:right;">${l.valorUnit ? App.fmtMoney(l.qtde * l.valorUnit) : '—'}</td>
              <td class="cell-tag">${escapeHtml(l._sc || '—')}</td>
              <td><span class="badge badge-${PAR_STATUS_BADGE[l._status]}">${l._status}</span></td>
              <td style="white-space:nowrap;">${l.manual ? '<span class="badge badge-accent" title="Adicionado manualmente" style="margin-right:4px;">manual</span>' : ''}<button class="btn btn-sm" data-par-edit="${l.id}" title="Editar">${Icon('edit', 12)}</button> <button class="btn btn-sm btn-danger" data-par-del="${l.id}" title="Excluir linha">${Icon('trash', 12)}</button></td>
            </tr>`).join('') || `<tr><td colspan="12"><div class="empty">${Icon('search', 26)}<span>Nenhuma linha corresponde aos filtros.</span></div></td></tr>`}
        </tbody>
      </table>
    </div>
    ${d.linhasFiltradas.length > PAR_LIMITE_DETALHADO ? `<div class="text-muted" style="font-size:12px;margin-top:8px;">Mostrando ${PAR_LIMITE_DETALHADO} de ${d.linhasFiltradas.length} linhas — filtre por setor ou busque para ver o restante.</div>` : ''}`}
  `;
}

// ----------------------------------------------------------------- Eventos
function ligarEventosParada() {
  const rerender = () => App.navigate('estoque', true);
  document.getElementById('btnParImportar')?.addEventListener('click', abrirImportParada);
  document.getElementById('btnParAdicionar')?.addEventListener('click', () => abrirFormMaterialParada());
  document.querySelectorAll('[data-par-edit]').forEach(b => b.addEventListener('click', () => abrirFormMaterialParada(b.dataset.parEdit)));
  document.querySelectorAll('[data-par-del]').forEach(b => b.addEventListener('click', () => {
    const l = Store.get('paradaEscopo', b.dataset.parDel);
    if (!l) return;
    App.confirmAction(`Excluir a linha ${escapeHtml(l.codigo)} — ${escapeHtml(l.equipamento || l.setor)}?`, () => {
      Store.remove('paradaEscopo', l.id);
      App.toast('Linha excluída.', 'success');
    });
  }));
  document.getElementById('btnParExportar')?.addEventListener('click', exportarParadaExcel);
  document.getElementById('btnParLimpar')?.addEventListener('click', () => {
    App.confirmAction('Apagar todo o escopo da parada importado? As Solicitações de Compra já registradas não são afetadas.', () => {
      Store.config = { ...Store.config, paradaImport: null };
      Store.removerEmLote('paradaEscopo', Store.all('paradaEscopo').map(l => l.id));
      _parSelecionados.clear();
      App.toast('Escopo da parada apagado.', 'success');
    });
  });
  document.querySelectorAll('[data-par-setor]').forEach(b => b.addEventListener('click', () => { _parSetor = b.dataset.parSetor; _parSelecionados.clear(); rerender(); }));
  document.querySelectorAll('[data-par-modo]').forEach(b => b.addEventListener('click', () => { _parModo = b.dataset.parModo; rerender(); }));
  document.getElementById('parStatus')?.addEventListener('change', e => { _parStatus = e.target.value; rerender(); });
  document.getElementById('parDescontar')?.addEventListener('change', e => { _parDescontarSaldo = e.target.checked; rerender(); });
  document.getElementById('parBusca')?.addEventListener('input', e => {
    _parBusca = e.target.value;
    clearTimeout(_parBuscaTimer);
    _parBuscaTimer = setTimeout(() => {
      rerender();
      const inp = document.getElementById('parBusca');
      if (inp) { inp.focus(); inp.selectionStart = inp.selectionEnd = inp.value.length; }
    }, 400);
  });
  const atualizarBotao = () => {
    const btn = document.getElementById('btnParSolicitar');
    if (!btn) return;
    const n = _parSelecionados.size;
    btn.disabled = !n;
    btn.innerHTML = `${Icon('mail', 15)} Solicitar Compra${n ? ` (${n})` : ''}`;
  };
  document.querySelectorAll('.par-check').forEach(cb => cb.addEventListener('change', e => {
    const c = e.target.dataset.parCodigo;
    if (e.target.checked) _parSelecionados.add(c); else _parSelecionados.delete(c);
    e.target.closest('tr').classList.toggle('row-selected', e.target.checked);
    atualizarBotao();
  }));
  document.getElementById('parSelAll')?.addEventListener('change', e => {
    document.querySelectorAll('.par-check').forEach(cb => {
      cb.checked = e.target.checked;
      if (e.target.checked) _parSelecionados.add(cb.dataset.parCodigo); else _parSelecionados.delete(cb.dataset.parCodigo);
      cb.closest('tr').classList.toggle('row-selected', e.target.checked);
    });
    atualizarBotao();
  });
  document.querySelectorAll('[data-par-abrir]').forEach(b => b.addEventListener('click', () => {
    const c = b.dataset.parAbrir;
    if (_parAbertos.has(c)) _parAbertos.delete(c); else _parAbertos.add(c);
    rerender();
  }));
  document.querySelectorAll('.par-qtd-input').forEach(inp => inp.addEventListener('change', e => {
    const c = e.target.dataset.parQtd;
    const v = e.target.value.trim() === '' ? 0 : Number(e.target.value.replace(',', '.'));
    if (!(v >= 0)) { App.toast('Quantidade inválida.', 'danger'); return; }
    if (v > 0) _parSelecionados.add(c); else _parSelecionados.delete(c);
    parSalvarAjuste([c], v); // o setter do config persiste e redesenha
  }));
  document.querySelectorAll('[data-par-reset]').forEach(a => a.addEventListener('click', e => {
    e.preventDefault();
    parSalvarAjuste([a.dataset.parReset], null);
  }));
  document.getElementById('btnParSolicitar')?.addEventListener('click', solicitarCompraParada);
}

// ------------------------------------------------------ Solicitar Compra
function solicitarCompraParada() {
  const d = parDados();
  const grupos = [..._parSelecionados].map(c => d.porCodigo.get(c)).filter(g => g && g.sugestao > 0);
  if (!grupos.length) { App.toast('Nenhum material com quantidade pendente selecionado.', 'danger'); return; }
  const linhas = grupos.map(g => ({ id: g.codigo, codigo: g.codigo, descricao: g.descricao, unidade: (g.unidade || 'UND').toUpperCase(), qtde: String(g.sugestao) }));
  abrirModalSolicitacaoCompra([], {
    linhasPreparadas: linhas,
    tipoInicial: 'Parada de Manutenção',
    aoConcluir: (codigos) => codigos.forEach(c => _parSelecionados.delete(c)),
    aoRegistrar: (sc, codigos) => {
      // Marca como "Solicitado" as linhas pendentes desses códigos no(s) setor(es) visível(is).
      const set = new Set(codigos);
      const scMap = new Map(Store.all('solicitacoesCompra').map(s => [s.id, s]));
      Store.all('paradaEscopo').forEach(l => {
        if (set.has(l.codigo) && (!_parSetor || l.setor === _parSetor) && parStatusLinha(l, scMap) === 'Sem SC') l.solicitacaoId = sc.id;
      });
      const aj = { ...parAjustes() };
      codigos.forEach(c => delete aj[parChaveAjuste(c)]); // ajuste manual já virou solicitação
      Store.config = { ...Store.config, paradaAjustes: aj }; // persiste
    },
  });
}

// Nome da pasta da árvore de Ativos → setor usado no escopo da parada.
// "PLANTA 04" → P04 · "DESCARGA" → DES · outras pastas ficam com o próprio nome.
function parSetorDaPasta(nome) {
  const n = String(nome || '').trim().toUpperCase();
  const m = n.match(/PLANTA\s*0*(\d+)/);
  if (m) return 'P' + m[1].padStart(2, '0');
  if (/^DESCARGA/.test(n)) return 'DES';
  return n;
}

// --------------------------------------------------- Adicionar / editar manual
// Mesmos campos da planilha. Setor livre (ex.: "P04" cria uma planta nova).
// O código busca descrição/UN/valor primeiro no próprio escopo e depois no Estoque.
function abrirFormMaterialParada(id) {
  const atual = id ? Store.get('paradaEscopo', id) : null;
  const escopo = Store.all('paradaEscopo');
  const setores = [...new Set(escopo.map(l => l.setor))].sort();
  const equips = [...new Set(escopo.map(l => l.equipamento).filter(Boolean))].sort();
  const catalogo = new Map();
  Store.all('estoque').forEach(e => { if (e.codigo && !catalogo.has(e.codigo)) catalogo.set(e.codigo, { descricao: e.descricao, unidade: (e.unidade || 'UND').toUpperCase(), valorUnit: e.custoUnitario || 0 }); });
  escopo.forEach(l => catalogo.set(l.codigo, { descricao: l.descricao, unidade: l.unidade, valorUnit: l.valorUnit || catalogo.get(l.codigo)?.valorUnit || 0 }));
  const ult = abrirFormMaterialParada._ultimo || {};
  const v = atual || { setor: _parSetor || ult.setor || '', equipamento: ult.equipamento || '', item: ult.item || '', atividade: ult.atividade || '', ativoId: ult.ativoId || '' };
  const campo = (idc, label, val, extra = '') => `<div class="field ${extra}"><label>${label}</label><input id="${idc}" value="${escapeHtml(val ?? '')}" ${idc === 'pmSetor' ? 'list="pmSetores"' : idc === 'pmEquip' ? 'list="pmEquips"' : idc === 'pmCodigo' ? 'list="pmCodigos"' : ''}></div>`;

  const body = document.createElement('div');
  body.innerHTML = `
    <datalist id="pmSetores">${setores.map(s => `<option value="${escapeHtml(s)}">`).join('')}</datalist>
    <datalist id="pmEquips">${equips.map(s => `<option value="${escapeHtml(s)}">`).join('')}</datalist>
    <datalist id="pmCodigos">${[...catalogo.entries()].slice(0, 5000).map(([c, x]) => `<option value="${escapeHtml(c)}">${escapeHtml(x.descricao || '')}</option>`).join('')}</datalist>
    <div class="section-title" style="margin:0 0 6px;">Equipamento — árvore de Ativos</div>
    <div style="border:1px solid var(--border);border-radius:8px;margin-bottom:14px;">
      <div style="padding:8px;border-bottom:1px solid var(--border-soft);">
        <input id="pmArvBusca" placeholder="Buscar equipamento ou TAG na árvore..." style="width:100%;background:var(--surface-2);border:1px solid var(--border);border-radius:6px;padding:7px 10px;color:var(--text);font-size:13px;box-sizing:border-box;">
      </div>
      <div id="pmArvore" style="max-height:230px;overflow-y:auto;padding:4px 0;"></div>
    </div>
    <div class="form-grid">
      ${campo('pmSetor', 'Setor / Planta *', v.setor)}
      ${campo('pmEquip', 'Equipamento', v.equipamento)}
      ${campo('pmItem', 'Item', v.item)}
      ${campo('pmAtiv', 'Atividade principal', v.atividade)}
      ${campo('pmTarefa', 'Tarefa', v.tarefa, 'field-span-2')}
      ${campo('pmCodigo', 'Código *', v.codigo)}
      ${campo('pmDesc', 'Material *', v.descricao)}
      ${campo('pmQtde', 'Qtde *', v.qtde)}
      ${campo('pmUn', 'UN', v.unidade || 'UND')}
      ${campo('pmValor', 'Valor Unit. (R$)', v.valorUnit || '')}
    </div>
    <p class="text-muted" style="font-size:11.5px;margin:10px 0 0;">Para uma planta nova é só digitar o setor (ex.: <strong>P04</strong>). Ao digitar o código, material, UN e valor são preenchidos pelo escopo ou pelo Estoque.</p>`;
  const footer = document.createElement('div');
  footer.style.cssText = 'display:flex;gap:8px;justify-content:flex-end;width:100%;flex-wrap:wrap;';
  footer.innerHTML = `<button class="btn" id="pmCancel">Cancelar</button>
    ${atual ? '' : `<button class="btn btn-accent" id="pmSalvarOutro">${Icon('plus', 14)} Salvar e adicionar outro</button>`}
    <button class="btn btn-primary" id="pmSalvar">${Icon('check', 14)} Salvar</button>`;
  App.openModal({ title: atual ? 'Editar material da parada' : 'Adicionar material à parada', body, footer, size: 'lg' });
  renderIcons();
  const $ = i => document.getElementById(i);

  // Árvore: pastas (Store.caminhoPasta) com seus ativos; clicar num ativo
  // preenche Equipamento e Setor. Pastas começam fechadas, exceto a do setor atual
  // ou quando há busca.
  const ativos = Store.all('ativos');
  const porPasta = new Map();
  ativos.forEach(a => {
    const caminho = Store.caminhoPasta(a.pastaId) || 'Sem pasta';
    if (!porPasta.has(caminho)) porPasta.set(caminho, []);
    porPasta.get(caminho).push(a);
  });
  const pastasOrdenadas = [...porPasta.keys()].sort((a, b) => a.localeCompare(b, 'pt-BR', { numeric: true }));
  const abertas = new Set();
  let ativoSel = v.ativoId || '';
  function desenharArvore() {
    const q = $('pmArvBusca').value.trim().toLowerCase();
    const setorAtual = $('pmSetor').value.trim().toUpperCase();
    $('pmArvore').innerHTML = pastasOrdenadas.map(caminho => {
      const nomePasta = caminho.split(' / ').pop();
      const setor = parSetorDaPasta(nomePasta);
      const lista = porPasta.get(caminho)
        .filter(a => !q || `${a.tag} ${a.nome}`.toLowerCase().includes(q) || caminho.toLowerCase().includes(q))
        .sort((a, b) => String(a.tag).localeCompare(String(b.tag), 'pt-BR', { numeric: true }));
      if (!lista.length) return '';
      const aberta = q || abertas.has(caminho) || (setorAtual && setor === setorAtual);
      return `
        <div data-pm-pasta="${escapeHtml(caminho)}" style="padding:6px 12px;cursor:pointer;font-weight:600;font-size:12.5px;display:flex;justify-content:space-between;">
          <span>${aberta ? '▾' : '▸'} 📁 ${escapeHtml(nomePasta.trim())}</span>
          <span class="text-muted" style="font-weight:400;">${escapeHtml(setor)} · ${lista.length}</span>
        </div>
        ${aberta ? lista.map(a => `
          <div data-pm-ativo="${a.id}" style="padding:5px 12px 5px 34px;cursor:pointer;font-size:12.5px;${a.id === ativoSel ? 'background:color-mix(in srgb, var(--accent) 18%, transparent);' : ''}">
            <span class="cell-tag" style="margin-right:8px;">${escapeHtml(String(a.tag || '').trim())}</span>${escapeHtml(String(a.nome || '').trim())}
          </div>`).join('') : ''}`;
    }).join('') || '<div class="text-muted" style="padding:10px 12px;font-size:12.5px;">Nenhum ativo encontrado.</div>';
    $('pmArvore').querySelectorAll('[data-pm-pasta]').forEach(el => el.addEventListener('click', () => {
      const c = el.dataset.pmPasta;
      if (abertas.has(c)) abertas.delete(c); else abertas.add(c);
      desenharArvore();
    }));
    $('pmArvore').querySelectorAll('[data-pm-ativo]').forEach(el => el.addEventListener('click', () => {
      const a = Store.get('ativos', el.dataset.pmAtivo);
      if (!a) return;
      ativoSel = a.id;
      $('pmEquip').value = String(a.nome || '').trim().toUpperCase();
      $('pmSetor').value = parSetorDaPasta(Store.caminhoPasta(a.pastaId).split(' / ').pop());
      desenharArvore();
      $('pmCodigo').focus();
    }));
  }
  $('pmArvBusca').addEventListener('input', desenharArvore);
  $('pmEquip').addEventListener('input', () => { ativoSel = ''; });
  desenharArvore();

  $('pmCodigo').addEventListener('change', () => {
    const c = $('pmCodigo').value.trim().toUpperCase();
    $('pmCodigo').value = c;
    const x = catalogo.get(c);
    if (!x) return;
    if (!$('pmDesc').value.trim() || !atual) $('pmDesc').value = x.descricao || '';
    $('pmUn').value = x.unidade || 'UND';
    if (x.valorUnit) $('pmValor').value = x.valorUnit;
  });
  $('pmCancel').onclick = App.closeModal;
  const num = s => Number(String(s).trim().replace(/\./g, (m, o, str) => str.includes(',') ? '' : '.').replace(',', '.')) || 0;
  function salvar(outro) {
    const dados = {
      setor: $('pmSetor').value.trim().toUpperCase(),
      equipamento: $('pmEquip').value.trim().toUpperCase(),
      item: $('pmItem').value.trim(),
      atividade: $('pmAtiv').value.trim(),
      tarefa: $('pmTarefa').value.trim(),
      codigo: $('pmCodigo').value.trim().toUpperCase(),
      descricao: $('pmDesc').value.trim().toUpperCase(),
      unidade: ($('pmUn').value.trim() || 'UND').toUpperCase(),
      qtde: num($('pmQtde').value),
      valorUnit: num($('pmValor').value),
      ativoId: ativoSel || '',
      ativoTag: ativoSel ? String(Store.get('ativos', ativoSel)?.tag || '').trim() : '',
    };
    if (!dados.setor || !dados.codigo || !dados.descricao || !(dados.qtde > 0)) {
      App.toast('Preencha Setor, Código, Material e uma quantidade maior que zero.', 'danger');
      return;
    }
    abrirFormMaterialParada._ultimo = { setor: dados.setor, equipamento: dados.equipamento, item: dados.item, atividade: dados.atividade, ativoId: dados.ativoId };
    if (atual) { Store.update('paradaEscopo', atual.id, dados); App.toast('Material atualizado.', 'success'); App.closeModal(); return; }
    Store.add('paradaEscopo', { ...dados, qtdeDesejada: dados.qtde, manual: true });
    App.toast(`${dados.codigo} adicionado em ${dados.setor}.`, 'success');
    App.closeModal();
    if (outro) abrirFormMaterialParada();
  }
  $('pmSalvar').onclick = () => salvar(false);
  $('pmSalvarOutro')?.addEventListener('click', () => salvar(true));
}

// ------------------------------------------------------------------ Import
function abrirImportParada() {
  const body = document.createElement('div');
  body.innerHTML = `
    <p class="text-muted" style="font-size:12.5px;margin:0 0 14px;">Selecione a planilha da parada. São lidas todas as abas cujo nome começa com <strong>ESCOPO</strong> — o que vem depois vira o setor (ex: "ESCOPO P01" → P01). Colunas usadas: EQUIPAMENTO, ITEM, ATIVIDADE PRINCIPAL, TAREFA, QTDE SOLICITADA (ou QTDE DESEJADA), UN, CÓDIGO, MATERIAIS UTILIZADOS e VALOR UNIT. O nº de SC da planilha não é importado — tudo começa como "Sem SC" e só muda quando for solicitado por esta aba.</p>
    <div class="form-grid">
      <div class="field field-span-2"><label>Nome da parada</label><input id="parNome" value="${escapeHtml(Store.config.paradaImport?.nome || `Parada Técnica ${new Date().getFullYear() + (new Date().getMonth() >= 9 ? 1 : 0)}`)}"></div>
      <div class="field field-span-2"><label>Planilha (.xlsx)</label><input type="file" id="parArquivo" accept=".xlsx,.xlsm,.xls"></div>
    </div>
    <p class="text-muted" style="font-size:11.5px;margin:10px 0 0;">Reimportar substitui o escopo atual (os materiais adicionados manualmente são mantidos). Linhas que já tinham sido solicitadas pelo CMMS continuam marcadas como "Solicitado".</p>
    <div id="parPreview" style="margin-top:12px;"></div>`;
  const footer = document.createElement('div');
  footer.style.cssText = 'display:flex;gap:8px;justify-content:flex-end;width:100%;';
  footer.innerHTML = `<button class="btn" id="parCancel">Cancelar</button><button class="btn btn-primary" id="parOk" disabled>${Icon('check', 15)} Importar</button>`;
  App.openModal({ title: 'Importar escopo da parada', body, footer, size: 'lg' });
  renderIcons();

  let lidas = null, nomeArquivo = '';
  document.getElementById('parCancel').onclick = App.closeModal;
  document.getElementById('parArquivo').addEventListener('change', e => {
    const f = e.target.files[0];
    if (!f) return;
    nomeArquivo = f.name;
    const reader = new FileReader();
    reader.onload = evt => {
      try {
        const wb = XLSX.read(evt.target.result, { type: 'array' });
        lidas = lerEscopoParada(wb);
      } catch (err) { console.error(err); lidas = null; }
      const prev = document.getElementById('parPreview');
      if (!lidas || !lidas.linhas.length) {
        prev.innerHTML = `<div class="card" style="border-color:rgba(242,73,92,.4);color:var(--danger);font-size:13px;">Nenhuma aba "ESCOPO ..." com a coluna CÓDIGO foi encontrada nessa planilha.</div>`;
        document.getElementById('parOk').disabled = true;
        return;
      }
      const codigos = new Set(lidas.linhas.map(l => l.codigo));
      prev.innerHTML = `<div class="card" style="font-size:13px;">
        <strong>${lidas.linhas.length}</strong> linhas com código · <strong>${codigos.size}</strong> códigos únicos<br>
        ${lidas.abas.map(a => `<span class="badge badge-neutral" style="margin:6px 6px 0 0;">${escapeHtml(a.setor)}: ${a.n} linhas</span>`).join('')}
        ${lidas.semCodigo ? `<div class="text-muted" style="margin-top:8px;font-size:12px;">${lidas.semCodigo} linha(s) com material mas sem código foram ignoradas.</div>` : ''}
      </div>`;
      document.getElementById('parOk').disabled = false;
    };
    reader.readAsArrayBuffer(f);
  });
  document.getElementById('parOk').onclick = () => {
    if (!lidas) return;
    // Preserva o vínculo com Solicitações já feitas pelo CMMS.
    const chave = l => `${l.setor}|${l.codigo}|${l.equipamento}|${l.tarefa}`;
    const antigos = new Map(Store.all('paradaEscopo').filter(l => l.solicitacaoId).map(l => [chave(l), l.solicitacaoId]));
    const manuais = Store.all('paradaEscopo').filter(l => l.manual); // adicionados à mão não se perdem ao reimportar
    Store.all('paradaEscopo').splice(0);
    lidas.linhas.forEach(l => {
      const solicitacaoId = antigos.get(chave(l));
      Store.addSilent('paradaEscopo', solicitacaoId ? { ...l, solicitacaoId } : l);
    });
    manuais.forEach(l => Store.addSilent('paradaEscopo', l));
    _parSelecionados.clear(); _parSetor = '';
    App.closeModal();
    Store.config = { ...Store.config, paradaImport: {
      nome: document.getElementById('parNome')?.value.trim() || 'Parada de Manutenção',
      arquivo: nomeArquivo,
      data: new Date().toLocaleDateString('pt-BR'),
    } }; // o setter persiste e redesenha
    App.toast(`${lidas.linhas.length} linhas importadas.`, 'success');
  };
}

function lerEscopoParada(wb) {
  const norm = s => String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toUpperCase().replace(/\s+/g, ' ').trim();
  const num = v => typeof v === 'number' ? v : (Number(String(v).replace(/\./g, '').replace(',', '.')) || 0);
  const linhas = [], abas = [];
  let semCodigo = 0;
  wb.SheetNames.filter(n => /^ESCOPO\b/i.test(n.trim())).forEach(nome => {
    const setor = nome.trim().replace(/^ESCOPO\s*/i, '').trim() || nome;
    const aoa = XLSX.utils.sheet_to_json(wb.Sheets[nome], { header: 1, defval: '' });
    const hIdx = aoa.findIndex(r => r.some(c => norm(c) === 'CODIGO') && r.some(c => norm(c).startsWith('MATERIA')));
    if (hIdx < 0) return;
    const h = aoa[hIdx].map(norm);
    const col = (...nomes) => h.findIndex(c => nomes.some(n => c === n || c.startsWith(n)));
    const c = {
      equip: col('EQUIPAMENTO'), item: col('ITEM'), ativ: col('ATIVIDADE'), tarefa: col('TAREFA'),
      qSol: col('QTDE SOLICITADA', 'QTD SOLICITADA'), qDes: col('QTDE DESEJADA', 'QTD DESEJADA'),
      un: col('UN'), cod: col('CODIGO'), mat: col('MATERIA'), vUnit: col('VALOR UNIT'),
      sc: col('S.C', 'SC'), pc: col('P.C', 'PC'), prev: col('PREVISAO'),
    };
    const v = (r, i) => i >= 0 ? r[i] : '';
    let equip = '', item = '', ativ = '', n = 0;
    aoa.slice(hIdx + 1).forEach(r => {
      if (String(v(r, c.equip)).trim()) equip = String(v(r, c.equip)).trim();
      if (String(v(r, c.item)).trim()) item = String(v(r, c.item)).trim();
      if (String(v(r, c.ativ)).trim()) ativ = String(v(r, c.ativ)).trim();
      const codigo = String(v(r, c.cod)).trim().toUpperCase();
      const descricao = String(v(r, c.mat)).trim();
      if (!codigo) { if (descricao) semCodigo++; return; }
      const qtde = num(v(r, c.qSol)) || num(v(r, c.qDes));
      if (!qtde) return;
      linhas.push({
        setor, equipamento: equip, item, atividade: ativ, tarefa: String(v(r, c.tarefa)).trim(),
        codigo, descricao, unidade: (String(v(r, c.un)).trim() || 'UND').toUpperCase(),
        qtdeDesejada: num(v(r, c.qDes)), qtde,
        valorUnit: num(v(r, c.vUnit)),
      });
      n++;
    });
    abas.push({ setor, n });
  });
  return { linhas, abas, semCodigo };
}

// ------------------------------------------------------------------ Export
function exportarParadaExcel() {
  const salvoSetor = _parSetor, salvoBusca = _parBusca, salvoStatus = _parStatus;
  _parSetor = ''; _parBusca = ''; _parStatus = '';
  const d = parDados();
  _parSetor = salvoSetor; _parBusca = salvoBusca; _parStatus = salvoStatus;
  const consolidado = d.grupos.map(g => {
    const o = { 'Código': g.codigo, 'Material': g.descricao, 'UN': g.unidade };
    d.setores.forEach(s => { o[s] = g.porSetor[s] || 0; });
    Object.assign(o, {
      'Total': Math.round(g.total * 100) / 100, 'Saldo Estoque': g.saldo, 'A solicitar': g.sugestao,
      'Valor Unit.': g.valorUnit, 'Valor Total': Math.round(g.valorTotal * 100) / 100,
      'Valor a solicitar': Math.round(g.valorPendente * 100) / 100,
      'SC': [...g.scs].join(', '), 'Status': g.status,
    });
    return o;
  });
  const detalhado = d.linhasFiltradas.map(l => ({
    'Setor': l.setor, 'Equipamento': l.equipamento, 'Item': l.item, 'Atividade': l.atividade, 'Tarefa': l.tarefa,
    'Qtde': l.qtde, 'UN': l.unidade, 'Código': l.codigo, 'Material': l.descricao,
    'Valor Unit.': l.valorUnit, 'Valor Total': Math.round(l.qtde * (l.valorUnit || 0) * 100) / 100,
    'SC': l._sc, 'Status': l._status,
  }));
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(consolidado), 'Consolidado');
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(detalhado), 'Detalhado');
  XLSX.writeFile(wb, `parada-materiais-${new Date().toISOString().slice(0, 10)}.xlsx`);
}
