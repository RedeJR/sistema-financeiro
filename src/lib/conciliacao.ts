import "server-only";
import { paraLista, emLista } from "@/lib/filtro-multiplo";
import { prisma } from "@/lib/prisma";

// Cruza Despesas Pagas (Sistema 2 — Contas a Pagar) com os lançamentos de
// débito do extrato bancário (Sistema 1 — Conciliação de Extratos), ver
// PROJETO_SISTEMA_FINANCEIRO.md, "Integração dos dois sistemas".
//
// Critério de match: mesmo Posto PAGADOR, mesmo Banco (bancoPagamento da
// despesa == banco do lançamento), mesmo valor (em módulo — despesa é sempre
// positiva, débito do extrato é negativo) e mesma data de pagamento.
//
// "Posto pagador" (ver ContaAPagar.postoPagamentoId) é o posto de quem o
// dinheiro realmente saiu — normalmente igual ao posto dono da despesa
// (`postoId`), mas nem sempre: um posto às vezes paga conta de outro (ex:
// OLIVEIRA pagando despesa da SUL AMERICA). O LancamentoExtrato.postoId do
// outro lado é SEMPRE o posto da conta bancária de verdade (é de lá que o
// extrato foi importado), então o cruzamento tem que comparar com o posto
// PAGADOR da despesa, nunca com o dono — usar postoId aqui faz o motor nunca
// achar o lançamento certo (ele está no extrato de outro posto). `?? postoId`
// cobre o caso comum (postoPagamentoId não preenchido = pago pelo próprio
// posto da conta).
function chave(postoId: string, bancoId: string, valorAbs: string, dataIso: string): string {
  return `${postoId}|${bancoId}|${valorAbs}|${dataIso}`;
}

export async function rodarConciliacaoAutomatica(
  postoId?: string | string[],
  bancoId?: string
): Promise<{ novosVinculos: number }> {
  const postoIds = paraLista(postoId);
  const [despesas, lancamentos] = await Promise.all([
    prisma.contaAPagar.findMany({
      where: {
        paga: true,
        lancamentosExtratoConciliados: { none: {} },
        bancoPagamentoId: { not: null },
        // postoId aqui filtra pelo posto PAGADOR (ver comentário acima) —
        // cobre tanto quem tem postoPagamentoId explícito quanto quem usa o
        // próprio posto da conta (postoPagamentoId null).
        ...(postoIds.length ? { OR: [{ postoPagamentoId: { in: postoIds } }, { postoPagamentoId: null, postoId: { in: postoIds } }] } : {}),
        ...(bancoId ? { bancoPagamentoId: bancoId } : {}),
      },
      select: {
        id: true,
        postoId: true,
        postoPagamentoId: true,
        bancoPagamentoId: true,
        valor: true,
        dataPagamento: true,
      },
    }),
    prisma.lancamentoExtrato.findMany({
      where: {
        contaAPagarId: null,
        valor: { lt: 0 },
        ...emLista("postoId", postoIds),
        ...(bancoId ? { bancoId } : {}),
      },
      select: { id: true, postoId: true, bancoId: true, valor: true, data: true },
    }),
  ]);

  // Agrupa candidatos de cada lado pela mesma chave (posto pagador+banco+
  // valor+data) — só vira vínculo automático quando os dois lados têm
  // exatamente 1.
  const despesasPorChave = new Map<string, typeof despesas>();
  for (const d of despesas) {
    if (!d.bancoPagamentoId || !d.dataPagamento) continue;
    const postoPagador = d.postoPagamentoId ?? d.postoId;
    const k = chave(postoPagador, d.bancoPagamentoId, Number(d.valor).toFixed(2), d.dataPagamento.toISOString());
    const lista = despesasPorChave.get(k) ?? [];
    lista.push(d);
    despesasPorChave.set(k, lista);
  }

  const lancamentosPorChave = new Map<string, typeof lancamentos>();
  for (const l of lancamentos) {
    const k = chave(l.postoId, l.bancoId, Math.abs(Number(l.valor)).toFixed(2), l.data.toISOString());
    const lista = lancamentosPorChave.get(k) ?? [];
    lista.push(l);
    lancamentosPorChave.set(k, lista);
  }

  const vinculos: { lancamentoId: string; despesaId: string }[] = [];
  for (const [k, listaDespesas] of despesasPorChave) {
    if (listaDespesas.length !== 1) continue; // ambíguo desse lado
    const listaLancamentos = lancamentosPorChave.get(k);
    if (!listaLancamentos || listaLancamentos.length !== 1) continue; // sem match ou ambíguo do outro lado
    vinculos.push({ despesaId: listaDespesas[0].id, lancamentoId: listaLancamentos[0].id });
  }

  if (vinculos.length === 0) return { novosVinculos: 0 };

  // Timeout maior que o padrão (5s) — essa função roda a cada visita de
  // /despesas-pagas e /extratos/conciliacao (ver chamadas nas duas páginas),
  // e o volume de vínculos automáticos cresce junto com a base (bug real:
  // depois de relançar um lote grande de contas da OLIVEIRA, a lista de
  // vínculos passou de 5s pra gravar e a transação inteira estourava,
  // derrubando as duas páginas com erro 500 — ninguém conseguia nem ver
  // Despesas Pagas).
  await prisma.$transaction(
    vinculos.map((v) =>
      prisma.lancamentoExtrato.update({
        where: { id: v.lancamentoId },
        data: { contaAPagarId: v.despesaId },
      })
    ),
    { timeout: 60000, maxWait: 15000 }
  );

  return { novosVinculos: vinculos.length };
}

// Status agregado por dia+posto+banco, usado na listagem de Despesas Pagas
// (ver PROJETO_SISTEMA_FINANCEIRO.md "Integração dos dois sistemas").
//
// Critério: TOTAL do grupo (soma das despesas daquele dia/posto/banco)
// contra o TOTAL dos débitos do extrato categorizados "Despesas Pagas" no
// mesmo dia/posto/banco — não mais casamento linha a linha. Decisão da
// usuária: um pagamento lançado uma única vez aqui (ex: folha de
// pagamento/salário) às vezes sai do banco desmembrado em vários PIX/TED
// separados — nenhum deles bate sozinho com o valor da despesa, mas a SOMA
// bate. Comparar por total resolve isso sem exigir vínculo individual.
//
// Isso NÃO é comparar contra TODOS os débitos do dia (empréstimo, tarifa,
// transferência entre contas etc. fariam a soma nunca bater) — só entra na
// conta o que já está categorizado como "Despesas Pagas" no extrato, o
// mesmo escopo usado em conferenciaTotalDiario.
export type StatusConciliacaoGrupo = "CONCILIADO" | "DIVERGENTE" | "NAO_CONCILIADO";

export type GrupoParaStatus = {
  chave: string;
  // Posto PAGADOR do grupo (ver comentário no topo do arquivo) — quem chama
  // essa função precisa já ter resolvido postoPagamentoId ?? postoId antes
  // de montar o grupo, não o postoId (dono) direto.
  postoId: string;
  bancoId: string;
  data: Date;
  despesas: { id: string; valor: number }[];
};

function chaveGrupo(postoId: string, bancoId: string, dataIso: string): string {
  return `${postoId}|${bancoId}|${dataIso}`;
}

export async function statusConciliacaoPorGrupo(
  grupos: GrupoParaStatus[]
): Promise<Map<string, { status: StatusConciliacaoGrupo; totalExtrato: number }>> {
  const resultado = new Map<string, { status: StatusConciliacaoGrupo; totalExtrato: number }>();
  if (grupos.length === 0) return resultado;

  const postoIds = [...new Set(grupos.map((g) => g.postoId))];
  const bancoIds = [...new Set(grupos.map((g) => g.bancoId))];
  const tempos = grupos.map((g) => g.data.getTime());
  const dataMin = new Date(Math.min(...tempos));
  const dataMax = new Date(Math.max(...tempos));

  // Só pra saber se o extrato daquele dia/posto/banco já foi importado —
  // decide NAO_CONCILIADO (extrato nem chegou) x DIVERGENTE (chegou, total
  // não bate).
  const lancamentosQualquer = await prisma.lancamentoExtrato.findMany({
    where: {
      postoId: { in: postoIds },
      bancoId: { in: bancoIds },
      data: { gte: dataMin, lte: dataMax },
      valor: { lt: 0 },
    },
    select: { postoId: true, bancoId: true, data: true },
  });
  const existeExtratoPorChave = new Set<string>();
  for (const l of lancamentosQualquer) {
    existeExtratoPorChave.add(chaveGrupo(l.postoId, l.bancoId, l.data.toISOString()));
  }

  // Soma dos débitos "Despesas Pagas" do extrato, por dia+posto+banco —
  // soma tanto lançamento direto quanto divisões (ver
  // LancamentoExtratoDivisao), igual conferenciaTotalDiario faz.
  const categoriaDespesasPagas = await prisma.categoriaExtrato.findUnique({
    where: { nome: "DESPESAS PAGAS" },
  });
  const totalExtratoPorChave = new Map<string, number>();
  if (categoriaDespesasPagas) {
    const [diretos, divisoes] = await Promise.all([
      prisma.lancamentoExtrato.findMany({
        where: {
          postoId: { in: postoIds },
          bancoId: { in: bancoIds },
          data: { gte: dataMin, lte: dataMax },
          categoriaId: categoriaDespesasPagas.id,
        },
        select: { postoId: true, bancoId: true, data: true, valor: true },
      }),
      prisma.lancamentoExtratoDivisao.findMany({
        where: {
          categoriaId: categoriaDespesasPagas.id,
          lancamentoExtrato: {
            postoId: { in: postoIds },
            bancoId: { in: bancoIds },
            data: { gte: dataMin, lte: dataMax },
          },
        },
        select: { valor: true, lancamentoExtrato: { select: { postoId: true, bancoId: true, data: true } } },
      }),
    ]);
    // Soma com sinal (não Math.abs por linha) — um pagamento que saiu e
    // voltou (ex: PIX enviado + devolução, a usuária categoriza os dois como
    // "Despesas Pagas" pra zerar o efeito no total do dia) tem que se
    // cancelar aqui. Tirando o abs() de cada linha antes de somar, os dois
    // lançamentos contavam em dobro em vez de se anular (bug real, viu na
    // prática: SINERGIA 13/08, +232,75 e -232,75 viraram +465,50).
    for (const l of diretos) {
      const k = chaveGrupo(l.postoId, l.bancoId, l.data.toISOString());
      totalExtratoPorChave.set(k, (totalExtratoPorChave.get(k) ?? 0) + Number(l.valor));
    }
    for (const d of divisoes) {
      const k = chaveGrupo(
        d.lancamentoExtrato.postoId,
        d.lancamentoExtrato.bancoId,
        d.lancamentoExtrato.data.toISOString()
      );
      totalExtratoPorChave.set(k, (totalExtratoPorChave.get(k) ?? 0) + Number(d.valor));
    }
  }

  for (const g of grupos) {
    const k = chaveGrupo(g.postoId, g.bancoId, g.data.toISOString());
    let status: StatusConciliacaoGrupo;
    // totalExtratoPorChave é a soma COM SINAL (débito negativo) — o abs()
    // é só na hora de comparar com o total de despesas (sempre positivo).
    const totalExtrato = Math.abs(totalExtratoPorChave.get(k) ?? 0);
    if (!existeExtratoPorChave.has(k)) {
      status = "NAO_CONCILIADO";
    } else {
      const totalDespesas = g.despesas.reduce((soma, d) => soma + d.valor, 0);
      status = Math.abs(totalDespesas - totalExtrato) < 0.01 ? "CONCILIADO" : "DIVERGENTE";
    }
    resultado.set(g.chave, { status, totalExtrato });
  }

  return resultado;
}

// ---------------------------------------------------------------------------
// Combustíveis a Pagar: baixa automática via conciliação bancária.
// ---------------------------------------------------------------------------
// Diferença fundamental do motor acima (rodarConciliacaoAutomatica): aquele
// só casa despesas que JÁ estão marcadas como pagas (paga=true) com o
// lançamento correspondente — ele não decide SE algo foi pago, só liga dois
// registros que já sabem que foram. Combustível é o contrário: a conta
// nasce "a pagar" (paga=false) e é o PRÓPRIO casamento com o extrato que
// decide que foi paga — pedido explícito da usuária ("a baixa da conta será
// automática após a conciliação bancária").
//
// Critério de match, em duas passadas — agrupando as contas pendentes por
// posto+valor (não mais exigindo que o valor seja único entre TODAS as
// contas pendentes): duas contas do mesmo posto podem ter o valor
// exatamente igual (ex: dois boletos praticamente idênticos, um vencendo
// antes do outro) sem que isso trave a baixa automática das duas — o que
// importa é achar exatamente TANTOS candidatos quanto contas naquele grupo,
// não exatamente 1 candidato no sistema inteiro.
//
// 1) Mesmo posto PAGADOR (ContaAPagar.postoPagamentoId ?? postoId — pedido
//    da usuária: "às vezes mandamos combustível de um posto para o outro",
//    o lançamento só existe no extrato de quem realmente pagou) + mesmo
//    valor (em módulo) + lançamento categorizado "Combustíveis" no extrato
//    (a usuária já revisa/categoriza os débitos do extrato normalmente —
//    reaproveita esse trabalho em vez de pedir uma segunda categorização).
//    SEM exigir data igual: a data de vencimento do combustível é só uma
//    previsão, o débito real no banco pode cair em outro dia. Um grupo de k
//    contas com esse valor só baixa quando sobram exatamente k lançamentos
//    avulsos com esse valor pra esse posto pagador.
// 2) Pra quem sobrou sem par na passada 1 (pedido da usuária): ela às vezes
//    lança em Combustível a Pagar o valor somado de vários boletos que
//    vencem no mesmo dia — nesse caso o extrato tem VÁRIOS débitos
//    separados (um por boleto, às vezes até por parte de um boleto), não um
//    só. Testa combinações dos lançamentos "Combustíveis" ainda sem conta,
//    agrupados por posto+banco+DIA, procurando dividir esse dia em k
//    "pacotes" que somem o valor da conta — um por conta do grupo. Antes só
//    somava o dia inteiro como um bloco só, então um dia com dois boletos
//    (quatro lançamentos, por exemplo) somava os quatro juntos e nunca
//    batia com o valor de nenhuma conta sozinha — bug relatado pela usuária
//    em 2026-09-16 (conta de combustível do CANTAREIRA vencendo 08/09 sem
//    baixar, com o extrato mostrando 4 débitos daquele dia em vez de 1).
//
// Nos dois casos, só baixa quando o número de candidatos bate certinho com
// o número de contas do grupo (nem menos — sem candidato pra todo mundo —
// nem mais — ambíguo demais, pode sobrar um lançamento de outra coisa
// disfarçado de combinação válida) — mesmo princípio conservador do resto
// do sistema (categorizer.ts, motor de conciliação normal): ambíguo fica
// pra revisão manual em vez de arriscar ligar errado.
function chaveCombustivel(postoId: string, valorAbs: string): string {
  return `${postoId}|${valorAbs}`;
}

function chaveDiaCombustivel(postoId: string, bancoId: string, dataIso: string): string {
  return `${postoId}|${bancoId}|${dataIso}`;
}

type BaixaCombustivel = { contaId: string; lancamentoIds: string[]; data: Date; bancoId: string };

// Busca exaustiva (viável porque o volume por posto+banco+dia é sempre
// pequeno na prática — por isso a guarda de tamanho): tenta dividir `itens`
// em exatamente `k` grupos disjuntos que somem `alvo` cada um. Sobras (itens
// que não entram em nenhum grupo) são permitidas. Devolve a primeira
// divisão válida encontrada, ou null se não existir nenhuma.
function particionarEmKGrupos(
  itens: { id: string; valorAbs: number }[],
  alvo: number,
  k: number
): string[][] | null {
  if (k === 0) return [];
  if (itens.length < k || itens.length > 14) return null;

  function buscar(disponiveis: typeof itens, restante: number): string[][] | null {
    if (restante === 0) return [];
    const n = disponiveis.length;
    for (let mascara = 1; mascara < 1 << n; mascara++) {
      let soma = 0;
      const indices: number[] = [];
      for (let i = 0; i < n; i++) {
        if (mascara & (1 << i)) {
          soma += disponiveis[i].valorAbs;
          indices.push(i);
        }
      }
      if (Math.abs(soma - alvo) > 0.001) continue;
      const sobra = disponiveis.filter((_, i) => !indices.includes(i));
      const resto = buscar(sobra, restante - 1);
      if (resto !== null) {
        return [indices.map((i) => disponiveis[i].id), ...resto];
      }
    }
    return null;
  }

  return buscar(itens, k);
}

// Mesma ideia de busca exaustiva, mas pro sentido contrário: acha TODOS os
// subconjuntos de `itens` (com assinatura de valores distinta — duplicatas
// de valor não contam como combinação diferente) cuja soma bate com `alvo`.
// Usado na passada 3 pra achar que subconjunto de CONTAS pendentes de um
// posto soma o valor total de um lançamento (ou grupo de lançamentos) —
// o inverso de particionarEmKGrupos, que soma LANÇAMENTOS pro valor de 1
// conta.
function subconjuntosQueSomam(itens: { id: string; valor: number }[], alvo: number): string[][] {
  if (itens.length === 0 || itens.length > 14) return [];
  const porAssinatura = new Map<string, string[]>();
  const n = itens.length;
  for (let mascara = 1; mascara < 1 << n; mascara++) {
    let soma = 0;
    const ids: string[] = [];
    const valoresUsados: number[] = [];
    for (let i = 0; i < n; i++) {
      if (mascara & (1 << i)) {
        soma += itens[i].valor;
        ids.push(itens[i].id);
        valoresUsados.push(itens[i].valor);
      }
    }
    if (Math.abs(soma - alvo) > 0.001) continue;
    const assinatura = [...valoresUsados].sort((a, b) => a - b).map((v) => v.toFixed(2)).join(",");
    if (!porAssinatura.has(assinatura)) porAssinatura.set(assinatura, ids);
  }
  return [...porAssinatura.values()];
}

export async function rodarConciliacaoAutomaticaCombustiveis(): Promise<{ novasBaixas: number }> {
  const categoriaCombustiveis = await prisma.categoriaExtrato.findUnique({
    where: { nome: "COMBUSTÍVEIS" },
  });
  if (!categoriaCombustiveis) return { novasBaixas: 0 };

  const [pendentes, lancamentos] = await Promise.all([
    prisma.contaAPagar
      .findMany({
        where: { combustivel: true, paga: false, lancamentosExtratoConciliados: { none: {} } },
        select: { id: true, postoId: true, postoPagamentoId: true, valor: true, desconto: true },
      })
      // O que sai do banco é o valor do boleto menos o desconto — é esse líquido que se compara com o extrato.
      .then((contas) => contas.map(({ desconto, ...c }) => ({ ...c, valor: Number(c.valor) - Number(desconto) }))),
    prisma.lancamentoExtrato.findMany({
      where: { categoriaId: categoriaCombustiveis.id, contaAPagarId: null, valor: { lt: 0 } },
      select: { id: true, postoId: true, valor: true, data: true, bancoId: true },
    }),
  ]);

  // Posto PAGADOR da conta (ver ContaAPagar.postoPagamentoId) — normalmente
  // igual ao posto dono (`postoId`), mas às vezes é outro posto que cobriu a
  // conta pelo próprio banco (pedido da usuária: "às vezes mandamos
  // combustível de um posto para o outro"). O lançamento do extrato só
  // existe do lado de quem realmente pagou, então é ISSO que precisa bater
  // com o posto do lançamento — usar o dono nesse caso nunca acharia o
  // lançamento certo (ele está no extrato de outro posto).
  function postoPagador(p: { postoId: string; postoPagamentoId: string | null }): string {
    return p.postoPagamentoId ?? p.postoId;
  }

  const pendentesPorChave = new Map<string, typeof pendentes>();
  for (const p of pendentes) {
    const k = chaveCombustivel(postoPagador(p), Number(p.valor).toFixed(2));
    const lista = pendentesPorChave.get(k) ?? [];
    lista.push(p);
    pendentesPorChave.set(k, lista);
  }

  const lancamentosPorChave = new Map<string, typeof lancamentos>();
  for (const l of lancamentos) {
    const k = chaveCombustivel(l.postoId, Math.abs(Number(l.valor)).toFixed(2));
    const lista = lancamentosPorChave.get(k) ?? [];
    lista.push(l);
    lancamentosPorChave.set(k, lista);
  }

  // Passada 1: k contas com o mesmo valor batem com exatamente k
  // lançamentos avulsos daquele mesmo valor (pareados em qualquer ordem —
  // tanto faz qual lançamento vai pra qual conta quando os valores são
  // idênticos).
  const baixas: BaixaCombustivel[] = [];
  const contaIdsUsados = new Set<string>();
  const lancamentoIdsUsados = new Set<string>();
  for (const [k, listaPendentes] of pendentesPorChave) {
    const listaLancamentos = lancamentosPorChave.get(k);
    if (!listaLancamentos || listaLancamentos.length !== listaPendentes.length) continue;
    listaPendentes.forEach((conta, i) => {
      const l = listaLancamentos[i];
      baixas.push({ contaId: conta.id, lancamentoIds: [l.id], data: l.data, bancoId: l.bancoId });
      contaIdsUsados.add(conta.id);
      lancamentoIdsUsados.add(l.id);
    });
  }

  // Passada 2: pra quem sobrou, tenta achar — dentro de um único grupo
  // posto+banco+dia — uma divisão em k pacotes que somem o valor da conta,
  // sendo k o número de contas daquele posto+valor que ainda faltam. Só usa
  // esse grupo se ele resolver exatamente k (nem k+1, que seria mais
  // lançamento sobrando do que conta pra explicar — ambíguo) e se for o
  // único grupo do posto capaz de resolver esses k.
  const pendentesRestantesPorChave = new Map<string, typeof pendentes>();
  for (const p of pendentes) {
    if (contaIdsUsados.has(p.id)) continue;
    const k = chaveCombustivel(postoPagador(p), Number(p.valor).toFixed(2));
    const lista = pendentesRestantesPorChave.get(k) ?? [];
    lista.push(p);
    pendentesRestantesPorChave.set(k, lista);
  }

  const lancamentosRestantes = lancamentos.filter((l) => !lancamentoIdsUsados.has(l.id));
  const gruposDia = new Map<string, typeof lancamentosRestantes>();
  for (const l of lancamentosRestantes) {
    const k = chaveDiaCombustivel(l.postoId, l.bancoId, l.data.toISOString());
    const lista = gruposDia.get(k) ?? [];
    lista.push(l);
    gruposDia.set(k, lista);
  }
  const gruposPorPosto = new Map<string, { itens: typeof lancamentosRestantes; bancoId: string; data: Date }[]>();
  for (const itens of gruposDia.values()) {
    const lista = gruposPorPosto.get(itens[0].postoId) ?? [];
    lista.push({ itens, bancoId: itens[0].bancoId, data: itens[0].data });
    gruposPorPosto.set(itens[0].postoId, lista);
  }

  for (const [, listaPendentes] of pendentesRestantesPorChave) {
    const kNecessario = listaPendentes.length;
    const valorAlvo = Number(listaPendentes[0].valor);
    const gruposDoPosto = gruposPorPosto.get(postoPagador(listaPendentes[0])) ?? [];

    const gruposQueResolvem: { bancoId: string; data: Date; particao: string[][] }[] = [];
    for (const grupo of gruposDoPosto) {
      // Filtra o que já foi usado por OUTRO grupo posto+valor resolvido
      // nesta mesma passada — sem isso, dois grupos diferentes de valor
      // igual poderiam reivindicar o mesmo lançamento.
      const itensDisponiveis = grupo.itens.filter((l) => !lancamentoIdsUsados.has(l.id));
      const itensParaBusca = itensDisponiveis.map((l) => ({ id: l.id, valorAbs: Math.abs(Number(l.valor)) }));
      const particao = particionarEmKGrupos(itensParaBusca, valorAlvo, kNecessario);
      if (!particao) continue;
      const particaoMaior = particionarEmKGrupos(itensParaBusca, valorAlvo, kNecessario + 1);
      if (particaoMaior) continue; // esse grupo sozinho já é ambíguo (sobra pra mais um "pacote" do que precisa)
      gruposQueResolvem.push({ bancoId: grupo.bancoId, data: grupo.data, particao });
    }
    if (gruposQueResolvem.length !== 1) continue; // nenhum grupo resolve, ou mais de um resolve (ambíguo)

    const { particao, bancoId, data } = gruposQueResolvem[0];
    listaPendentes.forEach((conta, i) => {
      baixas.push({ contaId: conta.id, lancamentoIds: particao[i], data, bancoId });
      for (const id of particao[i]) lancamentoIdsUsados.add(id);
    });
  }

  // Passada 3: pra quem sobrou depois das duas primeiras (pedido da usuária:
  // "conciliação do valor total no dia") — um posto às vezes cobre, numa
  // ÚNICA linha do banco, o combustível dele MAIS o de outro posto que ele
  // pagou por fora (ex: GOODBYE pagando também a parte do SINERGIA no mesmo
  // boleto). Nesse caso não tem como dividir a linha do extrato — em vez
  // disso, busca um subconjunto das contas pendentes daquele posto PAGADOR
  // cuja soma bate com a soma de um dia inteiro de lançamentos.
  //
  // Um lançamento só aponta pra 1 conta por vez (ver
  // LancamentoExtrato.contaAPagarId), então quando o subconjunto tem mais
  // de 1 conta, só a de maior valor fica com os lançamentos vinculados — as
  // outras só são marcadas como pagas (data e banco corretos), sem
  // lançamento vinculado individualmente. Mesmo critério conservador das
  // passadas anteriores: só baixa quando existe exatamente 1 combinação de
  // contas que bate com aquele dia.
  const pendentesFinais = pendentes.filter((p) => !contaIdsUsados.has(p.id));
  const lancamentosFinais = lancamentos.filter((l) => !lancamentoIdsUsados.has(l.id));

  const gruposDiaFinal = new Map<string, typeof lancamentosFinais>();
  for (const l of lancamentosFinais) {
    const k = chaveDiaCombustivel(l.postoId, l.bancoId, l.data.toISOString());
    const lista = gruposDiaFinal.get(k) ?? [];
    lista.push(l);
    gruposDiaFinal.set(k, lista);
  }

  const pendentesPorPostoPagador = new Map<string, typeof pendentesFinais>();
  for (const p of pendentesFinais) {
    const posto = postoPagador(p);
    const lista = pendentesPorPostoPagador.get(posto) ?? [];
    lista.push(p);
    pendentesPorPostoPagador.set(posto, lista);
  }

  for (const itensGrupo of gruposDiaFinal.values()) {
    const postoDoGrupo = itensGrupo[0].postoId;
    const pendentesDoPosto = (pendentesPorPostoPagador.get(postoDoGrupo) ?? []).filter(
      (p) => !contaIdsUsados.has(p.id)
    );
    if (pendentesDoPosto.length === 0) continue;

    const somaLancamentos = itensGrupo.reduce((s, l) => s + Math.abs(Number(l.valor)), 0);
    const itensParaBusca = pendentesDoPosto.map((p) => ({ id: p.id, valor: Number(p.valor) }));
    const subconjuntos = subconjuntosQueSomam(itensParaBusca, somaLancamentos);
    if (subconjuntos.length !== 1) continue; // nenhuma combinação bate, ou mais de uma bate (ambíguo)

    const contasDoSubconjunto = pendentesDoPosto.filter((p) => subconjuntos[0].includes(p.id));
    const [contaPrincipal, ...outras] = [...contasDoSubconjunto].sort(
      (a, b) => Number(b.valor) - Number(a.valor)
    );

    baixas.push({
      contaId: contaPrincipal.id,
      lancamentoIds: itensGrupo.map((l) => l.id),
      data: itensGrupo[0].data,
      bancoId: itensGrupo[0].bancoId,
    });
    contaIdsUsados.add(contaPrincipal.id);
    for (const l of itensGrupo) lancamentoIdsUsados.add(l.id);

    for (const conta of outras) {
      baixas.push({
        contaId: conta.id,
        lancamentoIds: [],
        data: itensGrupo[0].data,
        bancoId: itensGrupo[0].bancoId,
      });
      contaIdsUsados.add(conta.id);
    }
  }

  if (baixas.length === 0) return { novasBaixas: 0 };

  // Mesmo motivo do timeout maior em rodarConciliacaoAutomatica acima — essa
  // função também roda a cada visita de /extratos/conciliacao, e o volume de
  // baixas automáticas cresce junto com a base.
  await prisma.$transaction(
    baixas.flatMap((b) => [
      prisma.contaAPagar.update({
        where: { id: b.contaId },
        data: { paga: true, dataPagamento: b.data, bancoPagamentoId: b.bancoId },
      }),
      prisma.lancamentoExtrato.updateMany({
        where: { id: { in: b.lancamentoIds } },
        data: { contaAPagarId: b.contaId },
      }),
    ]),
    { timeout: 60000, maxWait: 15000 }
  );

  return { novasBaixas: baixas.length };
}

export type CombustivelSemConta = {
  id: string;
  data: Date;
  postoNome: string;
  postoId: string;
  bancoNome: string;
  bancoId: string;
  valor: number;
};

// Lembrete: débito do extrato categorizado "Combustíveis" que sobrou sem
// nenhuma Combustível a Pagar vinculada (pedido da usuária, achado ao notar
// que uma baixa automática não tinha de onde vir — o dinheiro saiu do banco,
// mas ninguém tinha lançado aquele combustível no sistema). Cobre tanto o
// caso "zero candidato" quanto o "ambíguo" (rodarConciliacaoAutomaticaCombustiveis
// só liga sozinho quando é 1-pra-1) — os dois querem dizer "isso aqui precisa
// de alguém olhando".
//
// Só considera a partir do primeiro VENCIMENTO entre as Combustível a Pagar
// já lançadas — não a emissão/descarga (pedido explícito da usuária: teve
// descarga registrada em 31/08 pra combustível cujo vencimento e pagamento
// de verdade caem em setembro, mês em que ela começou a usar essa aba de
// propósito; usar a emissão pegava esse 31/08 e trazia aviso de um dia que
// não devia contar). Sem nenhuma Combustível a Pagar lançada ainda, não tem
// como saber desde quando comparar — devolve lista vazia em vez de arriscar
// um "desde sempre" que traria o histórico antigo (débito de combustível no
// extrato categorizado sem vínculo de propósito, no fluxo de antes dessa
// aba existir).
// Piso fixo: pedido da usuária em 08/10/2026 ("tira esses avisos de
// combustível do mês 09") — setembro já foi fechado/conferido, então só
// avisa a partir de outubro.
const COMBUSTIVEL_SEM_CONTA_A_PARTIR_DE = new Date("2026-10-01T00:00:00.000Z");

export async function combustiveisNoExtratoSemConta(): Promise<CombustivelSemConta[]> {
  const [categoriaCombustiveis, desde] = await Promise.all([
    prisma.categoriaExtrato.findUnique({ where: { nome: "COMBUSTÍVEIS" } }),
    prisma.contaAPagar.aggregate({
      where: { combustivel: true },
      _min: { dataVencimento: true },
    }),
  ]);
  if (!categoriaCombustiveis || !desde._min.dataVencimento) return [];

  const lancamentos = await prisma.lancamentoExtrato.findMany({
    where: {
      categoriaId: categoriaCombustiveis.id,
      contaAPagarId: null,
      valor: { lt: 0 },
      data: {
        gte:
          desde._min.dataVencimento > COMBUSTIVEL_SEM_CONTA_A_PARTIR_DE
            ? desde._min.dataVencimento
            : COMBUSTIVEL_SEM_CONTA_A_PARTIR_DE,
      },
    },
    include: { posto: true, banco: true },
    orderBy: { data: "asc" },
  });

  return lancamentos.map((l) => ({
    id: l.id,
    data: l.data,
    postoNome: l.posto.nome,
    postoId: l.postoId,
    bancoNome: l.banco.nome,
    bancoId: l.bancoId,
    valor: Number(l.valor),
  }));
}

// ---------------------------------------------------------------------------
// Conferência por total do dia (complementa o vínculo linha-a-linha acima).
// ---------------------------------------------------------------------------
// Pedido da usuária: o vínculo 1-a-1 só aponta problema quando os DOIS lados
// existem e o valor não bate — se uma despesa inteira nunca foi lançada em
// Contas a Pagar (nem existe pra comparar), ele fica quieto. Comparando o
// TOTAL do dia das Contas a Pagar pagas com o total do dia da categoria
// "Despesas Pagas" no extrato (que é justamente a categoria que a usuária
// usa pra marcar "esse débito é uma despesa paga do Sistema 2"), uma conta
// faltando aparece como diferença nos totais mesmo sem ter par nenhum.
//
// Some tanto lançamentos direto quanto divisões (ver LancamentoExtratoDivisao)
// — um lançamento dividido em Despesa Posto + Conveniência, por exemplo,
// contribui só pela fatia que for "Despesas Pagas", se houver.

export type LinhaConferenciaDiaria = {
  postoId: string;
  postoNome: string;
  data: Date;
  totalContasPagas: number;
  totalExtratoDespesasPagas: number;
  diferenca: number;
};

export async function conferenciaTotalDiario(params: {
  postoId?: string | string[];
  de?: string; // "YYYY-MM-DD"
  ate?: string;
}): Promise<LinhaConferenciaDiaria[]> {
  const { postoId, de, ate } = params;
  const postoIds = paraLista(postoId);

  const categoriaDespesasPagas = await prisma.categoriaExtrato.findUnique({
    where: { nome: "DESPESAS PAGAS" },
  });
  if (!categoriaDespesasPagas) return [];

  const dataUTC = (iso: string) => new Date(`${iso}T00:00:00.000Z`);
  const filtroData =
    de || ate
      ? { ...(de ? { gte: dataUTC(de) } : {}), ...(ate ? { lte: dataUTC(ate) } : {}) }
      : undefined;

  const [contasPagas, lancamentosDireto, divisoes, postos] = await Promise.all([
    prisma.contaAPagar.findMany({
      where: {
        paga: true,
        // Combustível tem reconciliação própria contra a categoria
        // "Combustíveis" do extrato (ver rodarConciliacaoAutomaticaCombustiveis),
        // já verificada 1-a-1 na hora da baixa — não é o tipo de despesa que
        // essa comparação por "Despesas Pagas" pretende cobrir. Contando ele
        // aqui também, o total do dia acusaria diferença falsa sempre que
        // teve combustível baixado (a extrato dele foi pra outra categoria).
        combustivel: false,
        // postoId filtra pelo posto PAGADOR (mesmo motivo do comentário no
        // topo do arquivo) — essa comparação é contra o extrato bancário
        // real, que é sempre do posto de quem pagou.
        ...(postoIds.length ? { OR: [{ postoPagamentoId: { in: postoIds } }, { postoPagamentoId: null, postoId: { in: postoIds } }] } : {}),
        ...(filtroData ? { dataPagamento: filtroData } : {}),
      },
      select: { postoId: true, postoPagamentoId: true, dataPagamento: true, valor: true },
    }),
    prisma.lancamentoExtrato.findMany({
      where: {
        categoriaId: categoriaDespesasPagas.id,
        ...emLista("postoId", postoIds),
        ...(filtroData ? { data: filtroData } : {}),
      },
      select: { postoId: true, data: true, valor: true },
    }),
    prisma.lancamentoExtratoDivisao.findMany({
      where: {
        categoriaId: categoriaDespesasPagas.id,
        lancamentoExtrato: {
          ...emLista("postoId", postoIds),
          ...(filtroData ? { data: filtroData } : {}),
        },
      },
      select: { valor: true, lancamentoExtrato: { select: { postoId: true, data: true } } },
    }),
    prisma.posto.findMany({ select: { id: true, nome: true } }),
  ]);

  const nomePosto = new Map(postos.map((p) => [p.id, p.nome]));

  type Acumulado = { totalContasPagas: number; totalExtrato: number };
  const porChave = new Map<string, Acumulado>();
  const chave = (postoId: string, data: Date) => `${postoId}|${data.toISOString().slice(0, 10)}`;
  function acc(postoId: string, data: Date): Acumulado {
    const k = chave(postoId, data);
    let a = porChave.get(k);
    if (!a) {
      a = { totalContasPagas: 0, totalExtrato: 0 };
      porChave.set(k, a);
    }
    return a;
  }

  for (const c of contasPagas) {
    if (!c.dataPagamento) continue;
    // Agrupa pelo posto PAGADOR, não pelo dono da despesa — ver comentário
    // no topo do arquivo (ContaAPagar.postoPagamentoId).
    acc(c.postoPagamentoId ?? c.postoId, c.dataPagamento).totalContasPagas += Number(c.valor);
  }
  // Soma com sinal (não Math.abs por linha, mesmo motivo de
  // statusConciliacaoPorGrupo acima) — um pagamento que saiu e voltou
  // (PIX + devolução, ambos categorizados "Despesas Pagas" pra zerar o
  // efeito no total do dia) precisa se cancelar na soma, não contar em
  // dobro.
  for (const l of lancamentosDireto) {
    acc(l.postoId, l.data).totalExtrato += Number(l.valor);
  }
  for (const d of divisoes) {
    acc(d.lancamentoExtrato.postoId, d.lancamentoExtrato.data).totalExtrato += Number(d.valor);
  }

  const linhas: LinhaConferenciaDiaria[] = [...porChave.entries()].map(([k, a]) => {
    const [pId, dataIso] = k.split("|");
    // totalExtrato acumulado é COM SINAL (débito negativo) — abs() só na
    // hora de exibir/comparar com o total de contas pagas (sempre positivo).
    const totalExtratoAbs = Math.abs(a.totalExtrato);
    return {
      postoId: pId,
      postoNome: nomePosto.get(pId) ?? "—",
      data: dataUTC(dataIso),
      totalContasPagas: a.totalContasPagas,
      totalExtratoDespesasPagas: totalExtratoAbs,
      diferenca: Math.round((a.totalContasPagas - totalExtratoAbs) * 100) / 100,
    };
  });

  linhas.sort((x, y) => y.data.getTime() - x.data.getTime() || x.postoNome.localeCompare(y.postoNome));
  return linhas;
}

// Sentido contrário da conferência acima: lançado em Despesas Pagas MAIOR que o extrato (pedido da usuária,
// 08/12/2026). Aqui a comparação é por dia+posto+BANCO, a mesma do selo "Divergente", e só onde o extrato daquele
// banco já foi importado — pelo total do dia, toda despesa de banco sem extrato (dinheiro, conta ainda não
// importada) apareceria como "a mais".
export type LinhaLancadoAMaior = {
  postoId: string;
  postoNome: string;
  bancoId: string;
  bancoNome: string;
  data: Date;
  totalContasPagas: number;
  totalExtratoDespesasPagas: number;
  diferenca: number;
};

export async function lancadoAMaiorQueExtrato(params: {
  postoId?: string | string[];
  bancoId?: string;
  de?: string; // "YYYY-MM-DD"
  ate?: string;
}): Promise<LinhaLancadoAMaior[]> {
  const { postoId, bancoId, de, ate } = params;
  const postoIds = paraLista(postoId);
  const dataUTC = (iso: string) => new Date(`${iso}T00:00:00.000Z`);

  const [contasPagas, postos, bancos] = await Promise.all([
    prisma.contaAPagar.findMany({
      where: {
        paga: true,
        combustivel: false,
        bancoPagamentoId: bancoId ? bancoId : { not: null },
        ...(postoIds.length ? { OR: [{ postoPagamentoId: { in: postoIds } }, { postoPagamentoId: null, postoId: { in: postoIds } }] } : {}),
        dataPagamento: { not: null, ...(de ? { gte: dataUTC(de) } : {}), ...(ate ? { lte: dataUTC(ate) } : {}) },
      },
      select: { id: true, postoId: true, postoPagamentoId: true, bancoPagamentoId: true, dataPagamento: true, valor: true },
    }),
    prisma.posto.findMany({ select: { id: true, nome: true } }),
    prisma.banco.findMany({ select: { id: true, nome: true } }),
  ]);

  const grupos = new Map<string, GrupoParaStatus>();
  for (const c of contasPagas) {
    const pagador = c.postoPagamentoId ?? c.postoId;
    const chave = chaveGrupo(pagador, c.bancoPagamentoId!, c.dataPagamento!.toISOString());
    let g = grupos.get(chave);
    if (!g) {
      g = { chave, postoId: pagador, bancoId: c.bancoPagamentoId!, data: c.dataPagamento!, despesas: [] };
      grupos.set(chave, g);
    }
    g.despesas.push({ id: c.id, valor: Number(c.valor) });
  }

  const status = await statusConciliacaoPorGrupo([...grupos.values()]);
  const nomePosto = new Map(postos.map((p) => [p.id, p.nome]));
  const nomeBanco = new Map(bancos.map((b) => [b.id, b.nome]));

  const linhas: LinhaLancadoAMaior[] = [];
  for (const g of grupos.values()) {
    const s = status.get(g.chave);
    if (s?.status !== "DIVERGENTE") continue;
    const totalContasPagas = g.despesas.reduce((soma, d) => soma + d.valor, 0);
    const diferenca = Math.round((totalContasPagas - s.totalExtrato) * 100) / 100;
    if (diferenca < 0.01) continue;
    linhas.push({
      postoId: g.postoId,
      postoNome: nomePosto.get(g.postoId) ?? "—",
      bancoId: g.bancoId,
      bancoNome: nomeBanco.get(g.bancoId) ?? "—",
      data: g.data,
      totalContasPagas,
      totalExtratoDespesasPagas: s.totalExtrato,
      diferenca,
    });
  }
  linhas.sort((x, y) => y.data.getTime() - x.data.getTime() || x.postoNome.localeCompare(y.postoNome));
  return linhas;
}

// ---------------------------------------------------------------------------
// Painel de conciliação (dashboard da home): uma linha por posto, com uma
// "faixa" dia a dia do período — pedido da usuária foi bem específico: não é
// o VALOR que importa aqui, é "bater o olho e falar: o extrato desse posto
// tá sem conciliar desde tal dia". Por isso enumera TODO dia do período
// (mesmo sem nenhum dado dos dois lados), em vez de só os dias com
// movimento — um buraco na faixa é exatamente o sinal que ela quer ver.
//
// Mesma base de comparação de conferenciaTotalDiario (despesas pagas x
// extrato categorizado "Despesas Pagas", por posto PAGADOR) — só que aqui
// também aceita filtrar por banco (uma conta bancária específica de um
// posto que tenha mais de uma), e devolve o dia a dia em vez do total do
// período.
export type StatusCelulaDia = "sem-atividade" | "falta-extrato" | "falta-despesa" | "conciliado" | "divergente";

export type CelulaDiaria = {
  data: Date;
  despesaTotal: number;
  extratoTotal: number;
  status: StatusCelulaDia;
};

export type LinhaStatusPosto = {
  postoId: string;
  postoNome: string;
  celulas: CelulaDiaria[];
  totalDespesa: number;
  totalExtrato: number;
  diasComProblema: number; // falta-extrato + falta-despesa + divergente
  ultimoDiaComExtrato: Date | null; // último dia do período com extrato categorizado — base pro aviso "sem conciliar desde"
};

function classificarCelula(despesa: number, extrato: number): StatusCelulaDia {
  const temDespesa = despesa > 0.005;
  const temExtrato = extrato > 0.005;
  if (!temDespesa && !temExtrato) return "sem-atividade";
  if (temDespesa && !temExtrato) return "falta-extrato";
  if (!temDespesa && temExtrato) return "falta-despesa";
  return Math.abs(despesa - extrato) < 0.01 ? "conciliado" : "divergente";
}

export async function statusDiarioPorPosto(params: {
  postoId?: string | string[];
  bancoId?: string;
  de: string; // "YYYY-MM-DD"
  ate: string;
}): Promise<LinhaStatusPosto[]> {
  const { postoId, bancoId, de, ate } = params;
  const postoIds = paraLista(postoId);

  const categoriaDespesasPagas = await prisma.categoriaExtrato.findUnique({
    where: { nome: "DESPESAS PAGAS" },
  });
  if (!categoriaDespesasPagas) return [];

  const dataUTC = (iso: string) => new Date(`${iso}T00:00:00.000Z`);
  const dataInicio = dataUTC(de);
  const dataFim = dataUTC(ate);
  const filtroData = { gte: dataInicio, lte: dataFim };

  const [contasPagas, lancamentosDireto, divisoes, postos] = await Promise.all([
    prisma.contaAPagar.findMany({
      where: {
        paga: true,
        combustivel: false,
        ...(postoIds.length ? { OR: [{ postoPagamentoId: { in: postoIds } }, { postoPagamentoId: null, postoId: { in: postoIds } }] } : {}),
        ...(bancoId ? { bancoPagamentoId: bancoId } : {}),
        dataPagamento: filtroData,
      },
      select: { postoId: true, postoPagamentoId: true, dataPagamento: true, valor: true },
    }),
    prisma.lancamentoExtrato.findMany({
      where: {
        categoriaId: categoriaDespesasPagas.id,
        ...emLista("postoId", postoIds),
        ...(bancoId ? { bancoId } : {}),
        data: filtroData,
      },
      select: { postoId: true, data: true, valor: true },
    }),
    prisma.lancamentoExtratoDivisao.findMany({
      where: {
        categoriaId: categoriaDespesasPagas.id,
        lancamentoExtrato: {
          ...emLista("postoId", postoIds),
          ...(bancoId ? { bancoId } : {}),
          data: filtroData,
        },
      },
      select: { valor: true, lancamentoExtrato: { select: { postoId: true, data: true } } },
    }),
    prisma.posto.findMany({ where: { ativo: true }, orderBy: { nome: "asc" }, select: { id: true, nome: true } }),
  ]);

  type Acumulado = { despesa: number; extrato: number };
  const porChave = new Map<string, Acumulado>();
  const chave = (pId: string, data: Date) => `${pId}|${data.toISOString().slice(0, 10)}`;
  function acc(pId: string, data: Date): Acumulado {
    const k = chave(pId, data);
    let a = porChave.get(k);
    if (!a) {
      a = { despesa: 0, extrato: 0 };
      porChave.set(k, a);
    }
    return a;
  }

  for (const c of contasPagas) {
    if (!c.dataPagamento) continue;
    acc(c.postoPagamentoId ?? c.postoId, c.dataPagamento).despesa += Number(c.valor);
  }
  for (const l of lancamentosDireto) {
    acc(l.postoId, l.data).extrato += Number(l.valor);
  }
  for (const d of divisoes) {
    acc(d.lancamentoExtrato.postoId, d.lancamentoExtrato.data).extrato += Number(d.valor);
  }

  // Todo dia do período, na ordem — inclusive os sem nenhum dado, é o que
  // desenha o "buraco" na faixa.
  const dias: Date[] = [];
  for (let t = dataInicio.getTime(); t <= dataFim.getTime(); t += 86400000) {
    dias.push(new Date(t));
  }

  const postosRelevantes = postoIds.length ? postos.filter((p) => postoIds.includes(p.id)) : postos;

  const linhas: LinhaStatusPosto[] = postosRelevantes
    .map((p) => {
      let totalDespesa = 0;
      let totalExtrato = 0;
      let diasComProblema = 0;
      let ultimoDiaComExtrato: Date | null = null;

      const celulas: CelulaDiaria[] = dias.map((dia) => {
        const a = porChave.get(chave(p.id, dia));
        const despesa = a?.despesa ?? 0;
        const extrato = Math.abs(a?.extrato ?? 0);
        totalDespesa += despesa;
        totalExtrato += extrato;
        const status = classificarCelula(despesa, extrato);
        if (status === "falta-extrato" || status === "falta-despesa" || status === "divergente") diasComProblema++;
        if (extrato > 0.005) ultimoDiaComExtrato = dia;
        return { data: dia, despesaTotal: despesa, extratoTotal: extrato, status };
      });

      return {
        postoId: p.id,
        postoNome: p.nome,
        celulas,
        totalDespesa,
        totalExtrato,
        diasComProblema,
        ultimoDiaComExtrato,
      };
    })
    // Só mostra posto com alguma atividade no período (senão a lista fica
    // cheia de linha em branco de posto que nem opera nesse intervalo).
    .filter((l) => l.totalDespesa > 0 || l.totalExtrato > 0)
    .sort((a, b) => b.diasComProblema - a.diasComProblema || b.totalDespesa - a.totalDespesa);

  return linhas;
}
