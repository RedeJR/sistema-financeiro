import type { buscarDespesasPagas } from "../consulta";
import type { ArquivoDiario, PlanoDiario } from "./tipos";

type Conta = Awaited<ReturnType<typeof buscarDespesasPagas>>[number];

function formatarData(d: Date | null): string {
  return d ? d.toLocaleDateString("pt-BR", { timeZone: "UTC" }) : "";
}

const arred = (n: number) => Math.round(n * 100) / 100;

// Um arquivo por posto: quem PAGOU (igual à tela) ou, com "buscar pelo posto dono da despesa" marcado, o dono.
// Dentro de cada posto, as despesas agrupadas por plano de contas (na ordem dos grupos do plano de contas).
export function agruparPorPostoEPlano(contas: Conta[], postoDono: boolean): ArquivoDiario[] {
  const porPosto = new Map<string, { posto: string; planos: Map<string, { ordem: number; plano: PlanoDiario }> }>();
  for (const c of contas) {
    if (!c.dataPagamento) continue;
    const pagador = c.postoPagamento ?? c.posto;
    const alvo = postoDono ? c.posto : pagador;
    const nota = pagador.id === c.posto.id ? "" : postoDono ? ` (pago por ${pagador.nome})` : ` (despesa de ${c.posto.nome})`;

    let p = porPosto.get(alvo.id);
    if (!p) {
      p = { posto: alvo.nome, planos: new Map() };
      porPosto.set(alvo.id, p);
    }
    let pl = p.planos.get(c.planoContaId);
    if (!pl) {
      pl = { ordem: c.planoConta.grupo.ordem, plano: { grupo: c.planoConta.grupo.nome, plano: c.planoConta.nome, quantidade: 0, total: 0, linhas: [] } };
      p.planos.set(c.planoContaId, pl);
    }
    pl.plano.quantidade += 1;
    pl.plano.total += Number(c.valor);
    pl.plano.linhas.push({
      vencimento: formatarData(c.dataVencimento),
      pagamento: formatarData(c.dataPagamento),
      fornecedor: c.fornecedor.nome,
      descricao: `${c.descricao ?? ""}${nota}`.trim(),
      parcela: c.totalParcelas ? `${c.numeroParcela}/${c.totalParcelas}` : "",
      valor: Number(c.valor),
    });
  }

  return [...porPosto.values()]
    .sort((a, b) => a.posto.localeCompare(b.posto))
    .map((p) => {
      const planos = [...p.planos.values()]
        .sort((a, b) => a.ordem - b.ordem || a.plano.plano.localeCompare(b.plano.plano))
        .map(({ plano }) => {
          plano.linhas.sort((x, y) => x.fornecedor.localeCompare(y.fornecedor) || x.valor - y.valor);
          return { ...plano, total: arred(plano.total) };
        });
      return {
        posto: p.posto,
        quantidade: planos.reduce((s, pl) => s + pl.quantidade, 0),
        total: arred(planos.reduce((s, pl) => s + pl.total, 0)),
        planos,
      };
    });
}
