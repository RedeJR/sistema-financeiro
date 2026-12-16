import "server-only";
import { prisma } from "@/lib/prisma";

export type MovimentacaoEntrePostos = {
  id: string;
  data: Date;
  postoOrigemId: string;
  postoOrigemNome: string;
  postoDestinoId: string;
  postoDestinoNome: string;
  valor: number;
  tipo: "EMPRESTIMO" | "DEVOLUCAO";
  statusManual: string | null;
  observacao: string | null;
  vinculadoOrigem: boolean;
  vinculadoDestino: boolean;
};

export async function listarMovimentacoes(params: {
  postoId?: string | string[]; // participa como origem OU destino
  dataInicio?: Date;
  dataFim?: Date;
}): Promise<MovimentacaoEntrePostos[]> {
  const { postoId, dataInicio, dataFim } = params;
  const postoIds = Array.isArray(postoId) ? postoId : postoId ? [postoId] : [];
  const movs = await prisma.movimentacaoEntrePostos.findMany({
    where: {
      ...(postoIds.length ? { OR: [{ postoOrigemId: { in: postoIds } }, { postoDestinoId: { in: postoIds } }] } : {}),
      ...(dataInicio || dataFim
        ? { data: { ...(dataInicio ? { gte: dataInicio } : {}), ...(dataFim ? { lte: dataFim } : {}) } }
        : {}),
    },
    include: { postoOrigem: { select: { nome: true } }, postoDestino: { select: { nome: true } } },
    orderBy: [{ data: "asc" }, { createdAt: "asc" }],
  });
  return movs.map((m) => ({
    id: m.id,
    data: m.data,
    postoOrigemId: m.postoOrigemId,
    postoOrigemNome: m.postoOrigem.nome,
    postoDestinoId: m.postoDestinoId,
    postoDestinoNome: m.postoDestino.nome,
    valor: Number(m.valor),
    tipo: m.tipo,
    statusManual: m.statusManual,
    observacao: m.observacao,
    vinculadoOrigem: m.lancamentoExtratoOrigemId !== null,
    vinculadoDestino: m.lancamentoExtratoDestinoId !== null,
  }));
}

// --- Cálculo de saldo -------------------------------------------------
//
// Cada relação de empréstimo é identificada pelo par (Credor, Tomador) —
// quem emprestou originalmente pra quem. Um EMPRESTIMO soma nesse par na
// direção literal (Origem=Credor, Destino=Tomador). Uma DEVOLUCAO é o
// Tomador mandando dinheiro de volta pro Credor — na transação em si o
// dinheiro sai do Tomador (Origem da linha) e chega no Credor (Destino da
// linha), ou seja, o par de referência é o INVERSO do que está gravado na
// linha (Destino da linha, Origem da linha). Ver comentário no schema
// (MovimentacaoEntrePostos).

// Acerto de combustível (movimentação ligada a um boleto — contaAPagarId): o posto de origem pagou o boleto do posto
// de destino com o dinheiro dele, ou seja, na prática emprestou o valor ao dono do boleto — seja qual for o "tipo"
// gravado. Na relação de devedores ele não se mistura com os empréstimos e devoluções normais: aparece numa linha
// própria ("Acerto combustível") do par, e o resultado é compensado. Se o acerto passar da dívida, o excedente vira
// dívida no sentido contrário (ex: Cantareira devia 32.000 ao Lago, o acerto foi de 83.333,58 → o Lago passa a dever
// 51.333,58 à Cantareira).

export type LinhaSaldo = {
  descricao: string;
  valor: number;
  informativa?: boolean; // linha explicativa/subtotal: não soma no total
};

export type SaldoPorPar = {
  credorId: string;
  credorNome: string;
  tomadorId: string;
  tomadorNome: string;
  totalEmprestado: number; // só empréstimos/devoluções normais (sem acertos de combustível)
  totalDevolvido: number;
  saldoRegular: number; // totalEmprestado - totalDevolvido
  saldoCombustivel: number; // acertos de combustível aplicados a este par (negativo abate a dívida)
  devolucaoAcerto: number; // o que o posto que ficou devendo no acerto já devolveu a quem pagou o boleto (desfaz parte do abatimento)
  devolvidoNoAcerto: number; // no par inverso: a mesma devolução, já contada em devolucaoAcerto do outro par (não pode contar duas vezes)
  saldoAberto: number; // o que o tomador deve ao credor depois de tudo (acerto de combustível incluso)
  linhas: LinhaSaldo[];
};

const TOLERANCIA = 0.01;
const arred = (n: number) => Math.round(n * 100) / 100;

export type PeriodoSaldo = { dataInicio?: Date; dataFim?: Date };

// Primeiro dia e último dia (23:59:59.999Z) de um mês "YYYY-MM". Os acertos entre postos fecham a cada mês:
// no fechamento o saldo zera e um novo começa no mês seguinte, então a relação de devedores só considera
// os movimentos do próprio mês.
export function limitesDoMes(mes: string): { dataInicio: Date; dataFim: Date } {
  const [a, m] = mes.split("-").map(Number);
  return { dataInicio: new Date(Date.UTC(a, m - 1, 1)), dataFim: new Date(Date.UTC(a, m, 0, 23, 59, 59, 999)) };
}

export async function calcularSaldoPorPar(params: PeriodoSaldo = {}): Promise<SaldoPorPar[]> {
  const { dataInicio, dataFim } = params;
  const movs = await prisma.movimentacaoEntrePostos.findMany({
    where:
      dataInicio || dataFim
        ? { data: { ...(dataInicio ? { gte: dataInicio } : {}), ...(dataFim ? { lte: dataFim } : {}) } }
        : {},
    include: { postoOrigem: { select: { nome: true } }, postoDestino: { select: { nome: true } } },
  });

  const nomes = new Map<string, string>();
  const pares = new Map<string, SaldoPorPar>();
  const chave = (credorId: string, tomadorId: string) => `${credorId}|${tomadorId}`;
  const pega = (credorId: string, tomadorId: string): SaldoPorPar => {
    const k = chave(credorId, tomadorId);
    let par = pares.get(k);
    if (!par) {
      par = {
        credorId,
        credorNome: nomes.get(credorId) ?? "",
        tomadorId,
        tomadorNome: nomes.get(tomadorId) ?? "",
        totalEmprestado: 0,
        totalDevolvido: 0,
        saldoRegular: 0,
        saldoCombustivel: 0,
        devolucaoAcerto: 0,
        devolvidoNoAcerto: 0,
        saldoAberto: 0,
        linhas: [],
      };
      pares.set(k, par);
    }
    return par;
  };

  // Combustível: líquido emprestado entre dois postos, na ordem (menor id → maior id).
  const combustivel = new Map<string, number>();

  for (const m of movs) {
    nomes.set(m.postoOrigemId, m.postoOrigem.nome);
    nomes.set(m.postoDestinoId, m.postoDestino.nome);

    if (m.contaAPagarId) {
      const [a, b, sinal] = m.postoOrigemId < m.postoDestinoId ? [m.postoOrigemId, m.postoDestinoId, 1] : [m.postoDestinoId, m.postoOrigemId, -1];
      combustivel.set(chave(a, b), (combustivel.get(chave(a, b)) ?? 0) + sinal * Number(m.valor));
      continue;
    }

    const [credorId, tomadorId] =
      m.tipo === "EMPRESTIMO" ? [m.postoOrigemId, m.postoDestinoId] : [m.postoDestinoId, m.postoOrigemId];
    const par = pega(credorId, tomadorId);
    if (m.tipo === "EMPRESTIMO") par.totalEmprestado += Number(m.valor);
    else par.totalDevolvido += Number(m.valor);
  }
  for (const par of pares.values()) par.saldoRegular = par.totalEmprestado - par.totalDevolvido;

  // Aplica o acerto de combustível: se o posto que pagou (emprestou) devia ao dono do boleto, abate essa dívida;
  // senão, é um empréstimo novo dele ao dono do boleto.
  for (const [k, liquido] of combustivel) {
    if (Math.abs(liquido) < 0.005) continue;
    const [a, b] = k.split("|");
    const [emprestouId, recebeuId, valor] = liquido > 0 ? [a, b, liquido] : [b, a, -liquido];
    const dividaDoQuePagou = pares.get(chave(recebeuId, emprestouId))?.saldoRegular ?? 0;
    if (dividaDoQuePagou > TOLERANCIA) {
      const par = pega(recebeuId, emprestouId);
      par.saldoCombustivel -= valor;
      // Quem ficou devendo no acerto (o dono do boleto) pode já ter devolvido: uma devolução dele pra quem pagou
      // aparece como saldo regular NEGATIVO no par inverso. Isso desfaz, até o valor do acerto, o abatimento.
      const devolvidoAMais = -(pares.get(chave(emprestouId, recebeuId))?.saldoRegular ?? 0);
      if (devolvidoAMais > TOLERANCIA) {
        const usado = Math.min(valor, devolvidoAMais);
        par.devolucaoAcerto += usado;
        pega(emprestouId, recebeuId).devolvidoNoAcerto += usado; // evita contar a mesma devolução de novo no par inverso
      }
    } else pega(emprestouId, recebeuId).saldoCombustivel += valor;
  }

  // Resultado de cada par. Com acerto de combustível, o que passar da dívida vira dívida no sentido contrário.
  const excedentes: { par: SaldoPorPar; valor: number }[] = [];
  for (const par of [...pares.values()]) {
    const total = arred(par.saldoRegular + par.devolvidoNoAcerto + par.saldoCombustivel + par.devolucaoAcerto);
    if (Math.abs(par.saldoCombustivel) < 0.005) {
      par.saldoAberto = total; // comportamento de sempre
    } else {
      par.saldoAberto = Math.max(total, 0);
      if (total < -TOLERANCIA) excedentes.push({ par, valor: -total });
    }
  }
  const excedenteRecebido = new Map<SaldoPorPar, number>();
  for (const { par, valor } of excedentes) {
    const inverso = pega(par.tomadorId, par.credorId);
    inverso.saldoAberto = arred(inverso.saldoAberto + valor);
    excedenteRecebido.set(inverso, valor);
  }

  // Linhas que a tela mostra pra cada par.
  const excedenteDe = new Map(excedentes.map((e) => [e.par, e.valor]));
  for (const par of pares.values()) {
    const linhas: LinhaSaldo[] = [];
    const regular = arred(par.saldoRegular + par.devolvidoNoAcerto);
    const temRegular = Math.abs(regular) >= 0.005;
    if (Math.abs(par.saldoCombustivel) >= 0.005) {
      if (temRegular) linhas.push({ descricao: par.credorNome, valor: regular });
      linhas.push({ descricao: temRegular ? "Acerto combustível" : `${par.credorNome} — acerto combustível`, valor: arred(par.saldoCombustivel) });
      if (par.devolucaoAcerto >= 0.005) linhas.push({ descricao: "Devolução do acerto", valor: arred(par.devolucaoAcerto) });
      const excedente = excedenteDe.get(par);
      if (excedente) linhas.push({ descricao: `${par.credorNome} deve para ${par.tomadorNome}`, valor: arred(excedente), informativa: true });
      else if (temRegular) linhas.push({ descricao: `Saldo com ${par.credorNome}`, valor: par.saldoAberto, informativa: true });
    } else if (temRegular) {
      linhas.push({ descricao: par.credorNome, valor: regular });
    }
    const recebido = excedenteRecebido.get(par);
    if (recebido) linhas.push({ descricao: temRegular ? "Excedente de acerto de combustível" : par.credorNome, valor: arred(recebido) });
    par.linhas = linhas;
  }

  return [...pares.values()].sort(
    (a, b) => a.credorNome.localeCompare(b.credorNome) || a.tomadorNome.localeCompare(b.tomadorNome)
  );
}

export type BlocoDevedor = {
  postoId: string;
  postoNome: string;
  credores: { postoId: string; postoNome: string; saldo: number; linhas: LinhaSaldo[] }[];
  total: number;
};

// Só relações com saldo em aberto (> 1 centavo) — quitadas não aparecem,
// igual à planilha da usuária ("Relação de Devedores").
export async function calcularRelacaoDevedores(params: PeriodoSaldo = {}): Promise<BlocoDevedor[]> {
  const pares = await calcularSaldoPorPar(params);
  // Entra na relação o par com saldo em aberto ou com acerto de combustível (mesmo quando o acerto zera ou inverte a dívida).
  const emAberto = pares.filter((p) => p.saldoAberto > TOLERANCIA || Math.abs(p.saldoCombustivel) >= 0.005);

  const blocos = new Map<string, BlocoDevedor>();
  for (const p of emAberto) {
    const b = blocos.get(p.tomadorId) ?? { postoId: p.tomadorId, postoNome: p.tomadorNome, credores: [], total: 0 };
    b.credores.push({ postoId: p.credorId, postoNome: p.credorNome, saldo: p.saldoAberto, linhas: p.linhas });
    b.total += p.saldoAberto;
    blocos.set(p.tomadorId, b);
  }
  for (const b of blocos.values()) b.credores.sort((a, c) => a.postoNome.localeCompare(c.postoNome));
  return [...blocos.values()].sort((a, b) => a.postoNome.localeCompare(b.postoNome));
}

export type SaldoLiquidoPosto = {
  postoId: string;
  postoNome: string;
  credor: number; // a receber
  devedor: number; // a pagar
  liquido: number; // credor - devedor
};

// "É credor / Deve / Saldo líquido" por posto — soma dos saldos em aberto de
// cada par onde o posto é credor menos onde é tomador. Serve de conferência
// rápida: a soma de todos os líquidos deve dar zero (cada real emprestado em
// aberto é, ao mesmo tempo, crédito de um posto e débito de outro).
export async function calcularSaldoLiquidoPorPosto(params: PeriodoSaldo = {}): Promise<SaldoLiquidoPosto[]> {
  const pares = await calcularSaldoPorPar(params);
  const emAberto = pares.filter((p) => p.saldoAberto > TOLERANCIA);

  const porPosto = new Map<string, SaldoLiquidoPosto>();
  const pega = (id: string, nome: string) => {
    const existente = porPosto.get(id);
    if (existente) return existente;
    const novo = { postoId: id, postoNome: nome, credor: 0, devedor: 0, liquido: 0 };
    porPosto.set(id, novo);
    return novo;
  };
  for (const p of emAberto) {
    pega(p.credorId, p.credorNome).credor += p.saldoAberto;
    pega(p.tomadorId, p.tomadorNome).devedor += p.saldoAberto;
  }
  for (const s of porPosto.values()) s.liquido = s.credor - s.devedor;
  return [...porPosto.values()].sort((a, b) => a.postoNome.localeCompare(b.postoNome));
}
