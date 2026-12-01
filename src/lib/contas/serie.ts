// Alteração em série de Contas a Pagar: quando a usuária edita uma parcela (ou uma conta mensal/semanal) e escolhe
// "esta e as próximas", só o que ela MUDOU é copiado pras seguintes ainda em aberto — o resto de cada uma fica
// como está (ex: parcelas com valores diferentes não são igualadas se ela só trocou o banco). Cálculo puro, sem
// banco de dados, pra dar pra conferir isolado.

export type ContaDaSerie = {
  id: string;
  postoId: string;
  fornecedorId: string;
  planoContaId: string;
  bancoPrevistoId: string | null;
  numeroDocumento: string | null;
  valor: string; // "1234.56"
  descricao: string | null;
  observacao: string | null;
  dataEmissao: Date;
  dataVencimento: Date;
  numeroParcela: number | null;
  totalParcelas: number | null;
};

export type AlteracaoDaSerie = Partial<
  Pick<
    ContaDaSerie,
    "postoId" | "fornecedorId" | "planoContaId" | "bancoPrevistoId" | "numeroDocumento" | "valor" | "descricao" | "observacao" | "dataEmissao" | "dataVencimento"
  >
>;

const CAMPOS_COPIADOS = ["postoId", "fornecedorId", "planoContaId", "bancoPrevistoId", "numeroDocumento", "observacao"] as const;

function mesmaData(a: Date, b: Date): boolean {
  return a.getTime() === b.getTime();
}

function indiceMes(d: Date): number {
  return d.getUTCFullYear() * 12 + d.getUTCMonth();
}

// Dia `dia` no mês de índice `indice`, caindo no último dia quando o mês é mais curto (31 -> 28/02).
function dataNoMes(indice: number, dia: number): Date {
  const ano = Math.floor(indice / 12);
  const mes = indice % 12;
  const ultimo = new Date(Date.UTC(ano, mes + 1, 0)).getUTCDate();
  return new Date(Date.UTC(ano, mes, Math.min(dia, ultimo)));
}

// Número da parcela escrito no texto, ex: "26/36 PARCELA FGI" ou "PARC 05/25 RENEGOCIAÇÃO". Datas completas
// (05/12/2026) não contam.
function achaNumeroNoTexto(texto: string, total: number | null): { numero: number; total: number; trecho: string; inicio: number } | null {
  const padrao = /(^|[^\d/])(\d{1,3})(\s*\/\s*)(\d{1,3})(?![\d/])/g;
  for (const m of texto.matchAll(padrao)) {
    const numero = Number(m[2]);
    const doTexto = Number(m[4]);
    if (numero < 1 || numero > doTexto || doTexto < 2) continue;
    if (total !== null && doTexto !== total) continue;
    const inicio = (m.index ?? 0) + m[1].length;
    return { numero, total: doTexto, trecho: `${m[2]}${m[3]}${m[4]}`, inicio };
  }
  return null;
}

// Copia a descrição nova pra outra parcela trocando o número da parcela editada pelo número dela — senão todas as
// seguintes virariam "26/36".
function descricaoPara(nova: string | null, editada: ContaDaSerie, destino: ContaDaSerie): string | null {
  if (nova === null) return null;
  const totalConhecido = editada.totalParcelas ?? (editada.descricao ? (achaNumeroNoTexto(editada.descricao, null)?.total ?? null) : null);
  const noNovo = achaNumeroNoTexto(nova, totalConhecido);
  if (!noNovo) return nova;
  const numeroEditada = (editada.descricao ? achaNumeroNoTexto(editada.descricao, noNovo.total)?.numero : undefined) ?? editada.numeroParcela;
  const numeroDestino = (destino.descricao ? achaNumeroNoTexto(destino.descricao, noNovo.total)?.numero : undefined) ?? destino.numeroParcela;
  // Só renumera quando o número escrito é mesmo o da parcela editada; "12/2026" ou outro número qualquer fica igual.
  if (numeroEditada === null || numeroDestino === null || noNovo.numero !== numeroEditada) return nova;
  const largura = noNovo.trecho.split("/")[0].trim().length;
  const trecho = noNovo.trecho.replace(/^\d+/, String(numeroDestino).padStart(largura, "0"));
  return nova.slice(0, noNovo.inicio) + trecho + nova.slice(noNovo.inicio + noNovo.trecho.length);
}

export function calcularAlteracoesDaSerie(params: {
  antes: ContaDaSerie; // a conta editada, como estava
  depois: ContaDaSerie; // a conta editada, como ficou
  seguintes: ContaDaSerie[]; // próximas em aberto
  semanal: boolean; // série semanal: a data não é copiada
}): { id: string; dados: AlteracaoDaSerie }[] {
  const { antes, depois, seguintes, semanal } = params;
  const mudouData = !semanal && !mesmaData(antes.dataVencimento, depois.dataVencimento);
  const saltoMeses = indiceMes(depois.dataVencimento) - indiceMes(antes.dataVencimento);

  const alteracoes = seguintes.map((conta) => {
    const dados: AlteracaoDaSerie = {};
    for (const campo of CAMPOS_COPIADOS) {
      if ((antes[campo] ?? null) !== (depois[campo] ?? null)) Object.assign(dados, { [campo]: depois[campo] });
    }
    if (Number(antes.valor).toFixed(2) !== Number(depois.valor).toFixed(2)) dados.valor = depois.valor;
    if ((antes.descricao ?? null) !== (depois.descricao ?? null)) dados.descricao = descricaoPara(depois.descricao, antes, conta);
    if (mudouData) {
      const nova = dataNoMes(indiceMes(conta.dataVencimento) + saltoMeses, depois.dataVencimento.getUTCDate());
      dados.dataVencimento = nova;
      // Conta em que a emissão acompanha o vencimento (as geradas pela recorrência) continua assim.
      if (mesmaData(conta.dataEmissao, conta.dataVencimento)) dados.dataEmissao = nova;
    }
    return { id: conta.id, dados, ordem: conta.dataVencimento.getTime() };
  });

  // Ordem de gravação: ao empurrar meses pra frente grava da última pra primeira (e o contrário ao puxar pra trás),
  // pra uma parcela não passar, no meio do caminho, pela data que a vizinha ainda ocupa (série recorrente não
  // aceita duas contas na mesma data).
  alteracoes.sort((a, b) => (saltoMeses > 0 ? b.ordem - a.ordem : a.ordem - b.ordem));
  return alteracoes.filter((a) => Object.keys(a.dados).length > 0).map(({ id, dados }) => ({ id, dados }));
}
