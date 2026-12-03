import "server-only";
import { prisma } from "@/lib/prisma";
import { PARSERS, detectarAdquirente } from "./parsers";
import { encontrarPostoPorCnpj, encontrarPostoPorFragmento, paraCnpjDigitos } from "./postos";
import type { ArquivoEntrada } from "./tipos";
import { calcularAjusteAntecipacao } from "./antecipacao";
import { prazoParaDataPagamento } from "./normalizar";
import { aplicarGuiasVr, ehArquivoGuiasVr } from "./guiasVr";
import { MAQUININHAS_COM_VOUCHER, postoQueJaTemAsMesmasVendas, removerVouchersDuplicadosDasMaquininhas } from "./vouchersDuplicados";

export type ResultadoArquivoCartao = {
  arquivo: string;
  status: "ok" | "erro";
  adquirente?: string;
  gravados?: number;
  duplicados?: number;
  atualizados?: number; // vendas já gravadas que só tinham o valor líquido em branco
  mensagem?: string;
  // Só quando a importação foi pedida por partes (limite): posição da próxima
  // parte, ou null quando o arquivo terminou.
  proximoDeslocamento?: number | null;
};

type DadoTransacao = {
  postoId: string;
  adquirenteId: string;
  dataVenda: Date;
  horaVenda: string;
  tipoVenda: string;
  valorBruto: string;
  taxaRs: string | null;
  valorLiquido: string | null;
  bandeira: string | null;
  dataPagamento: Date | null;
  identificadorExterno: string | null;
  arquivoOrigem: string;
  // Posto dono da conta na adquirente, quando a venda foi lançada em outro posto (maquininha emprestada).
  postoRecebedorId?: string;
};

const TAMANHO_LOTE = 5000;

// Postos que não entram no sistema de cartões — as vendas deles vêm nos
// arquivos de vários postos (ex: Sem Parar) e são descartadas na importação.
const POSTOS_IGNORADOS = ["PHILIPS", "ABU-DHABI", "LISBOA"];

const ADQUIRENTES_LIQUIDO_PELA_TAXA = new Set(["PLUXEE", "VR"]);
const ADQUIRENTES_DE_VOUCHER_DUPLICADO = new Set([...MAQUININHAS_COM_VOUCHER, "VR", "ALELO", "PLUXEE"]);

// Venda que a adquirente mandou ANTES de liquidar (ex: Getnet exportado no
// próprio dia, sem líquido nem taxa) fica gravada com valorLiquido em branco —
// e reimportar o arquivo completo depois não a atualizava, porque a dedupe
// por identificador pula quem já existe. Aqui, pra cada venda com líquido no
// arquivo cuja cópia no banco está sem, preenche líquido/taxa/data de
// pagamento.
async function preencherLiquidoAusente(linhas: DadoTransacao[]): Promise<number> {
  const candidatas = linhas.filter((d) => d.identificadorExterno !== null && d.valorLiquido !== null);
  let atualizados = 0;
  for (let i = 0; i < candidatas.length; i += 2000) {
    const bloco = candidatas.slice(i, i + 2000);
    const existentes = await prisma.transacaoCartao.findMany({
      where: {
        valorLiquido: null,
        adquirenteId: bloco[0].adquirenteId,
        postoId: { in: [...new Set(bloco.map((d) => d.postoId))] },
        identificadorExterno: { in: bloco.map((d) => d.identificadorExterno!) },
      },
      select: { id: true, postoId: true, identificadorExterno: true },
    });
    if (existentes.length === 0) continue;
    const porChave = new Map(bloco.map((d) => [`${d.postoId}|${d.identificadorExterno}`, d]));
    const ids: string[] = [];
    const liquidos: string[] = [];
    const taxas: (string | null)[] = [];
    const pagamentos: (string | null)[] = [];
    for (const e of existentes) {
      const d = porChave.get(`${e.postoId}|${e.identificadorExterno}`);
      if (!d) continue;
      ids.push(e.id);
      liquidos.push(d.valorLiquido!);
      taxas.push(d.taxaRs);
      pagamentos.push(d.dataPagamento ? d.dataPagamento.toISOString().slice(0, 10) : null);
    }
    if (ids.length === 0) continue;
    await prisma.$executeRaw`
      UPDATE transacoes_cartao t
      SET "valorLiquido" = v.liq::numeric,
          "taxaRs" = COALESCE(v.taxa::numeric, t."taxaRs"),
          "dataPagamento" = COALESCE(v.pg::date, t."dataPagamento")
      FROM (
        SELECT unnest(${ids}::text[]) AS id, unnest(${liquidos}::text[]) AS liq,
               unnest(${taxas}::text[]) AS taxa, unnest(${pagamentos}::text[]) AS pg
      ) v
      WHERE t.id = v.id`;
    atualizados += ids.length;
  }
  return atualizados;
}

// Venda já gravada sem data de pagamento (ex: Cielo não informa a "Data prevista do pagamento" das vendas mais
// recentes): reimportar o arquivo depois, já com a data, preenche só essa data — nunca troca uma data existente.
async function preencherDataPagamentoAusente(linhas: DadoTransacao[]): Promise<number> {
  const candidatas = linhas.filter((d) => d.identificadorExterno !== null && d.dataPagamento !== null);
  const porAdquirente = new Map<string, DadoTransacao[]>();
  for (const d of candidatas) porAdquirente.set(d.adquirenteId, [...(porAdquirente.get(d.adquirenteId) ?? []), d]);
  let atualizados = 0;
  for (const [adquirenteId, grupo] of porAdquirente) {
    for (let i = 0; i < grupo.length; i += 2000) {
      const bloco = grupo.slice(i, i + 2000);
      const existentes = await prisma.transacaoCartao.findMany({
        where: {
          dataPagamento: null,
          adquirenteId,
          postoId: { in: [...new Set(bloco.map((d) => d.postoId))] },
          identificadorExterno: { in: bloco.map((d) => d.identificadorExterno!) },
        },
        select: { id: true, postoId: true, identificadorExterno: true },
      });
      if (existentes.length === 0) continue;
      const porChave = new Map(bloco.map((d) => [`${d.postoId}|${d.identificadorExterno}`, d]));
      const ids: string[] = [];
      const pagamentos: string[] = [];
      for (const e of existentes) {
        const d = porChave.get(`${e.postoId}|${e.identificadorExterno}`);
        if (!d?.dataPagamento) continue;
        ids.push(e.id);
        pagamentos.push(d.dataPagamento.toISOString().slice(0, 10));
      }
      if (ids.length === 0) continue;
      await prisma.$executeRaw`
        UPDATE transacoes_cartao t
        SET "dataPagamento" = v.pg::date
        FROM (
          SELECT unnest(${ids}::text[]) AS id, unnest(${pagamentos}::text[]) AS pg
        ) v
        WHERE t.id = v.id AND t."dataPagamento" IS NULL`;
      atualizados += ids.length;
    }
  }
  return atualizados;
}

// Vendas já gravadas antes de o sistema guardar a bandeira: reimportar o arquivo preenche só a bandeira delas
// (por posto, adquirente e identificador), sem criar nada novo.
async function preencherBandeiraAusente(linhas: DadoTransacao[]): Promise<number> {
  const porGrupo = new Map<string, { postoId: string; adquirenteId: string; bandeira: string; ids: string[] }>();
  for (const d of linhas) {
    if (!d.bandeira || !d.identificadorExterno) continue;
    const k = `${d.postoId}|${d.adquirenteId}|${d.bandeira}`;
    const g = porGrupo.get(k) ?? { postoId: d.postoId, adquirenteId: d.adquirenteId, bandeira: d.bandeira, ids: [] };
    g.ids.push(d.identificadorExterno);
    porGrupo.set(k, g);
  }
  let atualizadas = 0;
  for (const g of porGrupo.values()) {
    for (let i = 0; i < g.ids.length; i += 2000) {
      const r = await prisma.transacaoCartao.updateMany({
        where: { postoId: g.postoId, adquirenteId: g.adquirenteId, bandeira: null, identificadorExterno: { in: g.ids.slice(i, i + 2000) } },
        data: { bandeira: g.bandeira },
      });
      atualizadas += r.count;
    }
  }
  return atualizadas;
}

// `limite` (com `deslocamento`): grava só uma fatia das vendas do arquivo por
// chamada — a tela de upload chama de novo com o proximoDeslocamento devolvido
// até acabar. Arquivo multi-posto grande (Stone, ~35 mil linhas) leva ~30s pra
// gravar, perto demais do limite de 60s da função; em fatias cada chamada fica
// curta e falha de uma não perde o que as anteriores já gravaram.
export async function importarTransacoesCartao(params: {
  postoId: string;
  arquivos: ArquivoEntrada[];
  deslocamento?: number;
  limite?: number;
}): Promise<ResultadoArquivoCartao[]> {
  const { postoId, arquivos, deslocamento = 0, limite } = params;

  const posto = await prisma.posto.findUnique({ where: { id: postoId } });
  if (!posto) {
    return arquivos.map((a) => ({ arquivo: a.nome, status: "erro" as const, mensagem: "Posto não encontrado." }));
  }

  const todosPostos = await prisma.posto.findMany({ select: { id: true, nome: true, cnpj: true } });

  const resultados: ResultadoArquivoCartao[] = [];

  for (const arq of arquivos) {
    const chave = await detectarAdquirente(arq);
    if (!chave) {
      resultados.push({
        arquivo: arq.nome,
        status: "erro",
        mensagem:
          "Não reconheci a adquirente — nem pelo nome do arquivo, nem pelas colunas dele. Renomeie incluindo o nome da adquirente (ex: BARRAMARES_CIELO.csv).",
      });
      continue;
    }
    // Relatório de guias de reembolso da VR: não traz vendas, define a data de pagamento das já importadas.
    if (chave === "VR" && ehArquivoGuiasVr(arq.buffer)) {
      try {
        resultados.push(await aplicarGuiasVr({ nomeArquivo: arq.nome, buffer: arq.buffer }));
      } catch (err) {
        resultados.push({ arquivo: arq.nome, status: "erro", adquirente: "VR", mensagem: err instanceof Error ? err.message : "Erro ao ler as guias da VR." });
      }
      continue;
    }
    const definicao = PARSERS[chave];

    try {
      const linhas = await definicao.parse(arq);

      if (linhas.length === 0) {
        resultados.push({
          arquivo: arq.nome,
          status: "ok",
          adquirente: definicao.nomeExibicao,
          gravados: 0,
          duplicados: 0,
          mensagem: "Nenhuma venda aprovada encontrada no arquivo.",
        });
        continue;
      }

      const adquirente = await prisma.adquirenteCartao.upsert({
        where: { nome: definicao.nomeExibicao },
        update: {},
        create: { nome: definicao.nomeExibicao },
      });

      // Linhas que o parser manda pra outra adquirente (ex: parceiros da Cielo -> ALELO/NAIP).
      const idsPorNome = new Map<string, string>([[definicao.nomeExibicao, adquirente.id]]);
      for (const nomeDestino of new Set(linhas.map((l) => l.adquirenteDestino).filter((n): n is string => !!n))) {
        const dest = await prisma.adquirenteCartao.upsert({ where: { nome: nomeDestino }, update: {}, create: { nome: nomeDestino } });
        idsPorNome.set(nomeDestino, dest.id);
      }
      const dedupeSemTipo = new Set<DadoTransacao>();

      let semPostoReconhecido = 0;
      let postosIgnoradosLinhas = 0;
      const idsPostosIgnorados = new Set(todosPostos.filter((p) => POSTOS_IGNORADOS.includes(p.nome.toUpperCase())).map((p) => p.id));
      const todosDados: DadoTransacao[] = [];

      for (const l of linhas) {
        let postoIdLinha = postoId;
        if (l.postoNomeForcado) {
          // Maquininha emprestada a outro posto (regra no parser): a venda vai pro posto indicado.
          const forcado = todosPostos.find((p) => p.nome.toUpperCase() === l.postoNomeForcado!.toUpperCase());
          if (!forcado) {
            semPostoReconhecido++;
            continue;
          }
          postoIdLinha = forcado.id;
        } else if (definicao.multiPosto === "cnpj") {
          const encontrado = l.postoCnpjSugerido ? encontrarPostoPorCnpj(todosPostos, l.postoCnpjSugerido) : null;
          if (!encontrado) {
            semPostoReconhecido++;
            continue;
          }
          postoIdLinha = encontrado.id;
        } else if (definicao.multiPosto === "nome") {
          const encontrado = l.postoTextoLivreSugerido
            ? encontrarPostoPorFragmento(todosPostos, l.postoTextoLivreSugerido)
            : null;
          if (!encontrado) {
            semPostoReconhecido++;
            continue;
          }
          postoIdLinha = encontrado.id;
        }
        if (definicao.multiPosto !== false && idsPostosIgnorados.has(postoIdLinha)) {
          postosIgnoradosLinhas++;
          continue;
        }
        const dadoLinha: DadoTransacao = {
          postoId: postoIdLinha,
          adquirenteId: idsPorNome.get(l.adquirenteDestino ?? definicao.nomeExibicao)!,
          dataVenda: l.dataVenda,
          horaVenda: l.horaVenda,
          tipoVenda: l.tipoVenda,
          valorBruto: l.valorBruto,
          taxaRs: l.taxaRs,
          valorLiquido: l.valorLiquido,
          bandeira: l.bandeira ?? null,
          dataPagamento: l.dataPagamento,
          identificadorExterno: l.identificadorExterno,
          arquivoOrigem: arq.nome,
          // Maquininha emprestada: a venda é do outro posto, mas o arquivo (e a conta na adquirente, e o repasse
          // pro banco) é do posto escolhido na tela.
          ...(l.postoNomeForcado && postoIdLinha !== postoId ? { postoRecebedorId: postoId } : {}),
        };
        todosDados.push(dadoLinha);
        if (l.dedupePorHorario) dedupeSemTipo.add(dadoLinha);
      }

      // Arquivo de posto único que traz o CNPJ de cada venda (Rede): se há vendas de OUTRO posto cadastrado, o
      // arquivo não é deste posto (ou é misto) e não pode entrar aqui. CNPJ que não bate com nenhum posto
      // cadastrado não bloqueia (filial, CNPJ antigo) — só o que aponta com certeza para outro posto.
      if (definicao.multiPosto === false && deslocamento === 0) {
        const prefixoDoPosto = posto.cnpj?.replace(/\D/g, "").slice(0, 5) ?? null;
        const outrosPostos = todosPostos.filter((p) => p.id !== postoId);
        const deOutroPosto = new Map<string, number>();
        for (const l of linhas) {
          if (!l.postoCnpjSugerido || l.postoNomeForcado) continue;
          const digitos = paraCnpjDigitos(l.postoCnpjSugerido);
          if (!digitos || (prefixoDoPosto && digitos.slice(0, 5) === prefixoDoPosto)) continue;
          const outro = encontrarPostoPorCnpj(outrosPostos, digitos);
          if (outro) deOutroPosto.set(outro.nome, (deOutroPosto.get(outro.nome) ?? 0) + 1);
        }
        if (deOutroPosto.size > 0) {
          const detalhe = [...deOutroPosto].map(([nome, n]) => `${n} de ${nome}`).join(", ");
          resultados.push({
            arquivo: arq.nome,
            status: "erro",
            adquirente: definicao.nomeExibicao,
            mensagem: `Este arquivo tem vendas de outro posto (${detalhe}), não só de ${posto.nome}. Nada foi gravado; confira o posto escolhido na tela e o arquivo exportado.`,
          });
          continue;
        }
      }

      if (definicao.multiPosto === false && deslocamento === 0) {
        const outroPosto = await postoQueJaTemAsMesmasVendas({
          postoId,
          adquirenteId: adquirente.id,
          // só as vendas do posto escolhido: as de maquininha emprestada vão pra outro posto de propósito.
          identificadores: todosDados.filter((d) => d.postoId === postoId).map((d) => d.identificadorExterno).filter((i): i is string => i !== null),
        });
        if (outroPosto) {
          resultados.push({
            arquivo: arq.nome,
            status: "erro",
            adquirente: definicao.nomeExibicao,
            mensagem: `Essas vendas já estão importadas no posto ${outroPosto} — parece arquivo de outro posto. Nada foi gravado; confira o posto escolhido na tela.`,
          });
          continue;
        }
      }

      let dados = limite ? todosDados.slice(deslocamento, deslocamento + limite) : todosDados;

      // Venda que já existe no mesmo posto/dia/hora/valor (ex: NAIP vinda do relatório da
      // própria NAIP, com outro tipo e por isso outro identificador) não entra de novo.
      const marcadas = dados.filter((d) => dedupeSemTipo.has(d));
      if (marcadas.length > 0) {
        const chaveVenda = (postoIdX: string, data: Date, hora: string, bruto: string | number) =>
          `${postoIdX}|${data.toISOString()}|${hora}|${Number(bruto).toFixed(2)}`;
        const existentes = await prisma.transacaoCartao.findMany({
          where: {
            adquirente: { nome: { in: ["ALELO", "NAIP"] } },
            OR: marcadas.map((d) => ({ postoId: d.postoId, dataVenda: d.dataVenda, horaVenda: d.horaVenda, valorBruto: d.valorBruto })),
          },
          select: { postoId: true, dataVenda: true, horaVenda: true, valorBruto: true },
        });
        const restantes = new Map<string, number>();
        for (const e of existentes) {
          const k = chaveVenda(e.postoId, e.dataVenda, e.horaVenda, Number(e.valorBruto));
          restantes.set(k, (restantes.get(k) ?? 0) + 1);
        }
        dados = dados.filter((d) => {
          if (!dedupeSemTipo.has(d)) return true;
          const k = chaveVenda(d.postoId, d.dataVenda, d.horaVenda, d.valorBruto);
          const n = restantes.get(k) ?? 0;
          if (n > 0) {
            restantes.set(k, n - 1);
            return false;
          }
          return true;
        });
      }

      // Premmia: o mesmo código de venda sai com a hora deslocada em 3h entre exportações (fuso), e como a hora
      // faz parte do identificador a venda entrava duas vezes (visto nos vales de setembro). Quando já existe
      // venda do mesmo posto com o mesmo código, dia, valor e tipo, não entra de novo, seja qual for a hora.
      if (definicao.nomeExibicao === "PREMMIA" && dados.length > 0) {
        const semHora = (identificador: string | null): string | null => {
          if (!identificador) return null;
          const [codigo, dia, , valor, tipo] = identificador.split("|");
          return codigo && dia && valor !== undefined && tipo !== undefined ? `${codigo}|${dia}|${valor}|${tipo}` : null;
        };
        const dias = dados.map((d) => d.dataVenda.getTime());
        const existentes = await prisma.transacaoCartao.findMany({
          where: {
            adquirenteId: adquirente.id,
            postoId: { in: [...new Set(dados.map((d) => d.postoId))] },
            dataVenda: { gte: new Date(Math.min(...dias)), lte: new Date(Math.max(...dias)) },
          },
          select: { postoId: true, identificadorExterno: true },
        });
        const jaTem = new Set(existentes.map((e) => `${e.postoId}|${semHora(e.identificadorExterno)}`));
        const idsExatos = new Set(existentes.map((e) => `${e.postoId}|${e.identificadorExterno}`));
        dados = dados.filter((d) => {
          const chave = semHora(d.identificadorExterno);
          return chave === null || !jaTem.has(`${d.postoId}|${chave}`) || idsExatos.has(`${d.postoId}|${d.identificadorExterno}`);
        });
      }

      // Relatório de vendas sem líquido (Pluxee, VR): o parser deixa
      // líquido = bruto; aqui aplica a taxa cadastrada pro posto em Taxas de
      // Cartão (campo Débito, único usado por adquirente voucher).
      if (ADQUIRENTES_LIQUIDO_PELA_TAXA.has(definicao.nomeExibicao)) {
        const cadastrosTaxa = await prisma.taxaCartao.findMany({
          where: { adquirenteId: adquirente.id, postoId: { in: [...new Set(dados.map((d) => d.postoId))] } },
          select: { postoId: true, taxaDebito: true, taxaCreditoVista: true },
        });
        const pctPorPosto = new Map(cadastrosTaxa.filter((c) => c.taxaDebito !== null).map((c) => [c.postoId, Number(c.taxaDebito)]));
        // Pluxee: o Gift tem taxa própria, cadastrada em "Crédito à vista" (o Combustível usa o campo Débito)
        const pctGiftPorPosto = new Map(cadastrosTaxa.filter((c) => c.taxaCreditoVista !== null).map((c) => [c.postoId, Number(c.taxaCreditoVista)]));
        for (const d of dados) {
          const pct = (definicao.nomeExibicao === "PLUXEE" && d.bandeira === "GIFT" ? pctGiftPorPosto.get(d.postoId) : undefined) ?? pctPorPosto.get(d.postoId);
          if (pct === undefined) continue;
          const taxa = Math.round(Number(d.valorBruto) * pct) / 100;
          d.taxaRs = taxa.toFixed(2);
          d.valorLiquido = (Number(d.valorBruto) - taxa).toFixed(2);
        }
      }

      // Stone: o arquivo de vendas não traz data de pagamento, e o leitor assume crédito em D+2. Posto com crédito à
      // vista cadastrado em prazo longo e sem antecipação automática (ex: Goodbye, D+30) recebe o crédito no prazo
      // do cadastro — conferido com o arquivo de recebíveis da Stone (vencimento original = venda + 30 dias). O
      // crédito pré-pago segue em D+2.
      if (definicao.nomeExibicao === "STONE") {
        const cadastrosPrazo = await prisma.taxaCartao.findMany({
          where: { adquirenteId: adquirente.id, antecipacaoAutomatica: false, prazoCreditoVistaDias: { gte: 15 }, postoId: { in: [...new Set(dados.map((d) => d.postoId))] } },
          select: { postoId: true, prazoCreditoVistaDias: true },
        });
        const prazoPorPostoStone = new Map(cadastrosPrazo.map((c) => [c.postoId, c.prazoCreditoVistaDias]));
        for (const d of dados) {
          const prazo = prazoPorPostoStone.get(d.postoId);
          if (prazo && /^cr[eé]dito$/i.test(d.tipoVenda.trim())) d.dataPagamento = prazoParaDataPagamento(d.dataVenda, prazo);
        }
      }

      // Voucher passado na maquininha (Stone, PagSeguro, Rede): quem cobra a taxa é a emissora do voucher (a
      // "bandeira" da venda: PLUXEE ou VR), então vale a taxa dela cadastrada pro posto. Gift do Pluxee usa a taxa
      // própria (Crédito à vista no cadastro); o resto, a do Combustível (Débito).
      if (MAQUININHAS_COM_VOUCHER.includes(definicao.nomeExibicao)) {
        const emissoras = await prisma.taxaCartao.findMany({
          where: { adquirente: { nome: { in: ["PLUXEE", "VR"] } }, postoId: { in: [...new Set(dados.map((d) => d.postoId))] } },
          select: { postoId: true, taxaDebito: true, taxaCreditoVista: true, adquirente: { select: { nome: true } } },
        });
        const taxaEmissora = new Map(emissoras.map((e) => [`${e.postoId}|${e.adquirente.nome}`, e]));
        for (const d of dados) {
          if (!/^voucher/i.test(d.tipoVenda.trim()) || (d.bandeira !== "PLUXEE" && d.bandeira !== "VR")) continue;
          const e = taxaEmissora.get(`${d.postoId}|${d.bandeira}`);
          const pct = d.bandeira === "PLUXEE" && /gift/i.test(d.tipoVenda) && e?.taxaCreditoVista != null ? Number(e.taxaCreditoVista) : e?.taxaDebito != null ? Number(e.taxaDebito) : null;
          if (pct === null) continue;
          const taxa = Math.round(Number(d.valorBruto) * pct) / 100;
          d.taxaRs = taxa.toFixed(2);
          d.valorLiquido = (Number(d.valorBruto) - taxa).toFixed(2);
        }
      }

      // Crédito com antecipação automática cadastrada: vale a taxa e o prazo
      // do cadastro, não os do arquivo (ver antecipacao.ts).
      const cadastros = await prisma.taxaCartao.findMany({
        where: { adquirenteId: adquirente.id, antecipacaoAutomatica: true, postoId: { in: [...new Set(dados.map((d) => d.postoId))] } },
      });
      if (cadastros.length > 0) {
        const porPosto = new Map(
          cadastros.map((c) => [
            c.postoId,
            {
              taxaCreditoVista: c.taxaCreditoVista === null ? null : Number(c.taxaCreditoVista),
              prazoCreditoVistaDias: c.prazoCreditoVistaDias,
              taxaCreditoParcelado: c.taxaCreditoParcelado === null ? null : Number(c.taxaCreditoParcelado),
              prazoCreditoParceladoDias: c.prazoCreditoParceladoDias,
              taxaCreditoPrePago: c.taxaCreditoPrePago === null ? null : Number(c.taxaCreditoPrePago),
              prazoCreditoPrePagoDias: c.prazoCreditoPrePagoDias,
            },
          ])
        );
        for (const d of dados) {
          if (d.adquirenteId !== adquirente.id) continue; // parceiros (ALELO/NAIP) têm regra própria
          const cadastro = porPosto.get(d.postoId);
          const ajuste = cadastro && calcularAjusteAntecipacao(d, definicao.nomeExibicao, cadastro);
          if (ajuste) Object.assign(d, ajuste);
        }
      }
      const proximoDeslocamento = limite ? (deslocamento + limite < todosDados.length ? deslocamento + limite : null) : undefined;

      // Linhas COM identificador: a constraint (posto,adquirente,identificador)
      // no banco cuida da dedupe sozinha (skipDuplicates abaixo) — é o dado
      // confiável que a própria adquirente manda, então duas linhas com
      // identificadores diferentes são sempre vendas diferentes, mesmo com
      // data/hora/valor/tipo iguais (duas vendas de R$50 no mesmo minuto).
      //
      // Linhas SEM identificador (nenhum parser atual deixa isso acontecer,
      // mas o campo é opcional pra adquirente futura sem um): sem dado
      // confiável, o fallback é comparar (posto,adquirente,data,hora,valor,
      // tipo) — só entre ELAS MESMAS, contra o que já existe no banco E
      // dentro do próprio lote sendo importado. Não pode virar uma segunda
      // constraint única no banco: bloquearia duas vendas DIFERENTES (com
      // identificador único cada) que coincidissem nesses quatro campos —
      // já aconteceu de verdade num teste com um arquivo real.
      const semIdentificador = dados.filter((d) => d.identificadorExterno === null);
      const chaveSemIdentificador = (d: {
        postoId: string;
        adquirenteId: string;
        dataVenda: Date;
        horaVenda: string;
        valorBruto: string;
        tipoVenda: string;
      }) => `${d.postoId}|${d.adquirenteId}|${d.dataVenda.toISOString()}|${d.horaVenda}|${d.valorBruto}|${d.tipoVenda}`;

      let dadosParaGravar = dados;
      if (semIdentificador.length > 0) {
        const existentes = await prisma.transacaoCartao.findMany({
          where: {
            identificadorExterno: null,
            OR: semIdentificador.map((d) => ({
              postoId: d.postoId,
              adquirenteId: d.adquirenteId,
              dataVenda: d.dataVenda,
              horaVenda: d.horaVenda,
              valorBruto: d.valorBruto,
              tipoVenda: d.tipoVenda,
            })),
          },
          select: { postoId: true, adquirenteId: true, dataVenda: true, horaVenda: true, valorBruto: true, tipoVenda: true },
        });
        const jaExistem = new Set(existentes.map((e) => chaveSemIdentificador({ ...e, valorBruto: Number(e.valorBruto).toFixed(2) })));
        const vistosNoLote = new Set<string>();
        const semIdentificadorDuplicado = new Set(
          semIdentificador.filter((d) => {
            const k = chaveSemIdentificador(d);
            if (jaExistem.has(k) || vistosNoLote.has(k)) return true;
            vistosNoLote.add(k);
            return false;
          })
        );
        dadosParaGravar = dados.filter((d) => d.identificadorExterno !== null || !semIdentificadorDuplicado.has(d));
      }

      const atualizados = await preencherLiquidoAusente(dadosParaGravar);
      const datasPreenchidas = await preencherDataPagamentoAusente(dadosParaGravar);
      await preencherBandeiraAusente(dadosParaGravar);

      let gravadosTotal = 0;
      for (let i = 0; i < dadosParaGravar.length; i += TAMANHO_LOTE) {
        const r = await prisma.transacaoCartao.createMany({
          data: dadosParaGravar.slice(i, i + TAMANHO_LOTE),
          skipDuplicates: true,
        });
        gravadosTotal += r.count;
      }
      const gravado = { count: gravadosTotal };

      const partes: string[] = [];
      if (datasPreenchidas > 0) partes.push(`${datasPreenchidas} venda(s) que estavam sem data de pagamento ficaram com a data do arquivo`);
      if (ADQUIRENTES_DE_VOUCHER_DUPLICADO.has(definicao.nomeExibicao)) {
        const removidas = await removerVouchersDuplicadosDasMaquininhas([...new Set(dados.map((d) => d.postoId))]);
        if (removidas > 0) partes.push(`${removidas} venda(s) de voucher da maquininha removida(s) por já constarem no relatório do voucher`);
      }
      if (postosIgnoradosLinhas > 0 && deslocamento === 0) partes.push(`${postosIgnoradosLinhas} linha(s) de posto ignorado (Philips, Abu Dhabi, Lisboa), descartadas`);
      if (semPostoReconhecido > 0 && deslocamento === 0) partes.push(`${semPostoReconhecido} linha(s) de posto não reconhecido, ignoradas`);

      resultados.push({
        arquivo: arq.nome,
        status: "ok",
        adquirente: definicao.nomeExibicao,
        gravados: gravado.count,
        duplicados: dados.length - gravado.count,
        atualizados,
        mensagem: partes.length > 0 ? partes.join(" · ") : undefined,
        proximoDeslocamento,
      });
    } catch (err) {
      resultados.push({
        arquivo: arq.nome,
        status: "erro",
        adquirente: definicao.nomeExibicao,
        mensagem: err instanceof Error ? err.message : "Erro desconhecido ao processar o arquivo.",
      });
    }
  }

  return resultados;
}
