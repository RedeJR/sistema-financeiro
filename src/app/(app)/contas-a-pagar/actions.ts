"use server";

import { z } from "zod";
import { randomUUID } from "node:crypto";
import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { prisma } from "@/lib/prisma";
import { exigirPermissao, exigirPermissaoQualquer } from "@/lib/auth";
import { paraDecimalString } from "@/lib/dinheiro";
import { formatarDocumento } from "@/lib/documento";
import type { ContaAPagar, Prisma } from "@/generated/prisma/client";
import { calcularAlteracoesDaSerie, type ContaDaSerie } from "@/lib/contas/serie";
import { buscarProximasDaSerie } from "@/lib/contas/proximas";
import {
  isForeignKeyConstraintError,
  isUniqueConstraintError,
  valoresDoFormulario,
  type ActionState,
} from "@/lib/form-state";

const ROTA = "/contas-a-pagar";
const MAX_PARCELAS = 60;

function dataUTC(iso: string): Date {
  return new Date(`${iso}T00:00:00.000Z`);
}

// Cadastro rápido de fornecedor sem sair da tela de Contas a Pagar (ver
// PROJETO_SISTEMA_FINANCEIRO.md, "lápis" de edição inline). Não usa
// useActionState/redirect — é chamado direto de um onClick no formulário,
// que já está com outros campos preenchidos e não pode perder isso.
export async function criarFornecedorRapido(
  nome: string,
  documento: string | null
): Promise<{ id: string; nome: string } | { error: string }> {
  await exigirPermissao("CADASTROS", "editar");

  const nomeLimpo = nome.trim().toUpperCase();
  if (!nomeLimpo) return { error: "Informe o nome do fornecedor." };
  // Mesma normalização/checagem de duplicidade do cadastro completo (ver
  // cadastros/fornecedores/actions.ts) — aqui também, só que sem
  // useActionState, por isso o erro só vira uma string simples.
  const documentoFormatado = documento?.trim() ? formatarDocumento(documento) : null;

  let fornecedor;
  try {
    fornecedor = await prisma.fornecedor.create({
      data: { nome: nomeLimpo, documento: documentoFormatado },
    });
  } catch (e) {
    if (isUniqueConstraintError(e)) {
      return { error: "Já existe um fornecedor cadastrado com esse CNPJ/CPF." };
    }
    throw e;
  }

  revalidatePath("/cadastros/fornecedores");
  return { id: fornecedor.id, nome: fornecedor.nome };
}

function validarValor(v: string): string | null {
  return paraDecimalString(v);
}

const schemaComuns = z.object({
  postoId: z.string().trim().min(1, "Escolha um posto."),
  fornecedorId: z.string().trim().min(1, "Escolha um fornecedor."),
  planoContaId: z.string().trim().min(1, "Escolha uma conta do plano de contas."),
  // Vazio = sem banco previsto (ver ContaAPagar.bancoPrevistoId).
  bancoPrevistoId: z
    .string()
    .trim()
    .optional()
    .transform((v) => (v ? v : null)),
  dataEmissao: z.string().trim().min(1, "Informe a data de emissão."),
  numeroDocumento: z
    .string()
    .trim()
    .optional()
    .transform((v) => (v ? v : null)),
  descricao: z
    .string()
    .trim()
    .optional()
    .transform((v) => (v ? v : null)),
  observacao: z
    .string()
    .trim()
    .optional()
    .transform((v) => (v ? v : null)),
});

// A versão "única" (não parcelada) ainda usa dataVencimento/valor simples.
const schemaUnica = schemaComuns.extend({
  dataVencimento: z.string().trim().min(1, "Informe a data de vencimento."),
  valor: z
    .string()
    .trim()
    .min(1, "Informe o valor.")
    .transform((v, ctx) => {
      const decimal = validarValor(v);
      if (decimal === null) {
        ctx.addIssue({ code: "custom", message: "Valor inválido." });
        return z.NEVER;
      }
      return decimal;
    }),
});

// "" (nenhuma), "MENSAL" ou "SEMANAL" — ver o par de checkboxes Mensal/
// Semanal em formulario-conta-a-pagar.tsx (o front já impede marcar as duas
// ao mesmo tempo, isso aqui é só a defesa do lado do servidor).
function lerFrequenciaRecorrencia(formData: FormData): "MENSAL" | "SEMANAL" | null {
  const valor = formData.get("frequenciaRecorrencia");
  return valor === "MENSAL" || valor === "SEMANAL" ? valor : null;
}

export async function criarContaAPagar(
  _prev: ActionState,
  formData: FormData
): Promise<ActionState> {
  await exigirPermissao("CONTAS_A_PAGAR", "editar");

  const frequenciaRecorrencia = lerFrequenciaRecorrencia(formData);
  const recorrente = frequenciaRecorrencia !== null;
  const numeroParcelas = Math.max(1, Math.min(MAX_PARCELAS, Number(formData.get("numeroParcelas")) || 1));
  const diasSemanaRecorrencia = [...new Set(formData.getAll("diasSemana").map(Number))]
    .filter((n) => Number.isInteger(n) && n >= 0 && n <= 6)
    .sort();

  if (recorrente && numeroParcelas > 1) {
    return {
      error: "Uma despesa recorrente não pode ser parcelada ao mesmo tempo.",
      values: valoresDoFormulario(formData),
    };
  }
  if (frequenciaRecorrencia === "SEMANAL" && diasSemanaRecorrencia.length === 0) {
    return {
      error: "Escolha pelo menos um dia da semana pra recorrência semanal.",
      values: valoresDoFormulario(formData),
    };
  }

  try {
    if (numeroParcelas > 1 && !recorrente) {
      // Parcelas editadas individualmente na tela (uma linha de
      // vencimento+valor por parcela, pré-preenchidas mas ajustáveis antes
      // de salvar). Só precisa dos campos comuns aqui (dataVencimento/valor
      // vêm da grade, não desses campos base).
      const parsedComuns = schemaComuns.safeParse({
        postoId: formData.get("postoId"),
        fornecedorId: formData.get("fornecedorId"),
        planoContaId: formData.get("planoContaId"),
        bancoPrevistoId: formData.get("bancoPrevistoId"),
        dataEmissao: formData.get("dataEmissao"),
        numeroDocumento: formData.get("numeroDocumento"),
        descricao: formData.get("descricao"),
        observacao: formData.get("observacao"),
      });
      if (!parsedComuns.success) {
        return {
          error: parsedComuns.error.issues[0]?.message ?? "Dados inválidos.",
          values: valoresDoFormulario(formData),
        };
      }
      const dataEmissao = dataUTC(parsedComuns.data.dataEmissao);
      const base = {
        postoId: parsedComuns.data.postoId,
        fornecedorId: parsedComuns.data.fornecedorId,
        planoContaId: parsedComuns.data.planoContaId,
        bancoPrevistoId: parsedComuns.data.bancoPrevistoId,
        numeroDocumento: parsedComuns.data.numeroDocumento,
        descricao: parsedComuns.data.descricao,
        observacao: parsedComuns.data.observacao,
      };

      const vencimentos = formData.getAll("parcelaVencimento").map(String);
      const valoresBrutos = formData.getAll("parcelaValor").map(String);
      if (vencimentos.length !== numeroParcelas || valoresBrutos.length !== numeroParcelas) {
        return { error: "Preencha vencimento e valor de todas as parcelas.", values: valoresDoFormulario(formData) };
      }
      const linhas: { dataVencimento: Date; valor: string }[] = [];
      for (let i = 0; i < numeroParcelas; i++) {
        if (!vencimentos[i]) {
          return { error: `Informe o vencimento da parcela ${i + 1}.`, values: valoresDoFormulario(formData) };
        }
        const valorParcela = validarValor(valoresBrutos[i]);
        if (valorParcela === null) {
          return { error: `Valor inválido na parcela ${i + 1}.`, values: valoresDoFormulario(formData) };
        }
        linhas.push({ dataVencimento: dataUTC(vencimentos[i]), valor: valorParcela });
      }

      const grupoParcelamentoId = randomUUID();
      await prisma.contaAPagar.createMany({
        data: linhas.map((linha, i) => ({
          ...base,
          dataEmissao,
          dataVencimento: linha.dataVencimento,
          valor: linha.valor,
          grupoParcelamentoId,
          numeroParcela: i + 1,
          totalParcelas: numeroParcelas,
        })),
      });
    } else {
      // Única ou recorrente: um único safeParse lendo direto do FormData
      // (não reaproveita nenhum resultado já transformado de outro schema —
      // passar um numeroDocumento/descricao já virado null de volta pro
      // schema dava "expected string, received null", já que optional()
      // aceita undefined mas não null).
      const parsedUnica = schemaUnica.safeParse({
        postoId: formData.get("postoId"),
        fornecedorId: formData.get("fornecedorId"),
        planoContaId: formData.get("planoContaId"),
        bancoPrevistoId: formData.get("bancoPrevistoId"),
        dataEmissao: formData.get("dataEmissao"),
        numeroDocumento: formData.get("numeroDocumento"),
        descricao: formData.get("descricao"),
        observacao: formData.get("observacao"),
        dataVencimento: formData.get("dataVencimento"),
        valor: formData.get("valor"),
      });
      if (!parsedUnica.success) {
        return {
          error: parsedUnica.error.issues[0]?.message ?? "Dados inválidos.",
          values: valoresDoFormulario(formData),
        };
      }
      const dataEmissao = dataUTC(parsedUnica.data.dataEmissao);
      const dataVencimento = dataUTC(parsedUnica.data.dataVencimento);
      const base = {
        postoId: parsedUnica.data.postoId,
        fornecedorId: parsedUnica.data.fornecedorId,
        planoContaId: parsedUnica.data.planoContaId,
        bancoPrevistoId: parsedUnica.data.bancoPrevistoId,
        numeroDocumento: parsedUnica.data.numeroDocumento,
        descricao: parsedUnica.data.descricao,
        observacao: parsedUnica.data.observacao,
      };

      if (recorrente) {
        const id = randomUUID();
        await prisma.contaAPagar.create({
          data: {
            id,
            ...base,
            dataEmissao,
            dataVencimento,
            valor: parsedUnica.data.valor,
            recorrente: true,
            frequenciaRecorrencia,
            diasSemanaRecorrencia: frequenciaRecorrencia === "SEMANAL" ? diasSemanaRecorrencia : [],
            grupoRecorrenciaId: id,
          },
        });
      } else {
        await prisma.contaAPagar.create({
          data: { ...base, dataEmissao, dataVencimento, valor: parsedUnica.data.valor },
        });
      }
    }
  } catch (e) {
    if (isForeignKeyConstraintError(e)) {
      return {
        error: "Posto, fornecedor ou conta do plano de contas inválido.",
        values: valoresDoFormulario(formData),
      };
    }
    throw e;
  }

  revalidatePath(ROTA);
  redirect(destinoAposSalvar(formData));
}

// Volta pro filtro que já estava aplicado na lista de onde a usuária veio
// (ver campo oculto "voltarPara" em formulario-conta-a-pagar.tsx), em vez de
// cair sempre na lista sem filtro nenhum — pedido dela, dava retrabalho de
// filtrar de novo toda vez que lançava ou editava uma conta.
function destinoAposSalvar(formData: FormData): string {
  const voltarPara = formData.get("voltarPara");
  return typeof voltarPara === "string" && voltarPara ? voltarPara : ROTA;
}

function paraContaDaSerie(c: ContaAPagar | (Omit<ContaAPagar, "valor"> & { valor: string })): ContaDaSerie {
  return { ...c, valor: c.valor.toString() };
}

export async function atualizarContaAPagar(
  id: string,
  _prev: ActionState,
  formData: FormData
): Promise<ActionState> {
  // Alcançável tanto pelo Contas a Pagar quanto pelo botão "Editar" da
  // Conferência Diária — checagem da Server Action tem que bater com a da
  // página (ver contas-a-pagar/[id]/editar/page.tsx), senão quem só tem
  // Conferência Diária vê o formulário mas esbarra em "sem permissão" ao
  // salvar.
  await exigirPermissaoQualquer(["CONTAS_A_PAGAR", "CONFERENCIA_DIARIA"], "editar");

  const atual = await prisma.contaAPagar.findUniqueOrThrow({ where: { id } });
  if (atual.paga) {
    return {
      error: "Essa conta já foi paga — não dá mais pra editar por aqui. Pra corrigir, desfaça o pagamento em Despesas Pagas.",
    };
  }

  const parsed = schemaUnica.safeParse({
    postoId: formData.get("postoId"),
    fornecedorId: formData.get("fornecedorId"),
    planoContaId: formData.get("planoContaId"),
        bancoPrevistoId: formData.get("bancoPrevistoId"),
    dataEmissao: formData.get("dataEmissao"),
    dataVencimento: formData.get("dataVencimento"),
    numeroDocumento: formData.get("numeroDocumento"),
    valor: formData.get("valor"),
    descricao: formData.get("descricao"),
    observacao: formData.get("observacao"),
  });
  if (!parsed.success) {
    return {
      error: parsed.error.issues[0]?.message ?? "Dados inválidos.",
      values: valoresDoFormulario(formData),
    };
  }

  const dados = {
    ...parsed.data,
    dataEmissao: dataUTC(parsed.data.dataEmissao),
    dataVencimento: dataUTC(parsed.data.dataVencimento),
  };

  try {
    // Conta mensal/semanal/parcelada: o formulário pergunta se a alteração vale só pra esta ou também pras próximas
    // em aberto (botão "alcance"). Só o que mudou é copiado — ver src/lib/contas/serie.ts.
    const seguintes = formData.get("alcance") === "proximas" ? await buscarProximasDaSerie(atual) : [];
    const alteracoes = calcularAlteracoesDaSerie({
      antes: paraContaDaSerie(atual),
      depois: paraContaDaSerie({ ...atual, ...dados }),
      seguintes: seguintes.map(paraContaDaSerie),
      semanal: atual.frequenciaRecorrencia === "SEMANAL",
    });
    const principal = prisma.contaAPagar.update({ where: { id }, data: dados });
    const demais = alteracoes.map((a) => prisma.contaAPagar.update({ where: { id: a.id, paga: false }, data: a.dados }));
    // Empurrando a data pra frente, as seguintes saem do caminho antes (ver a ordem em calcularAlteracoesDaSerie).
    const empurrando = dados.dataVencimento > atual.dataVencimento;
    const operacoes: Prisma.PrismaPromise<unknown>[] = empurrando ? [...demais, principal] : [principal, ...demais];
    await prisma.$transaction(operacoes);
  } catch (e) {
    if (isUniqueConstraintError(e)) {
      return {
        error: "Já existe outra conta dessa mesma série nessa data. Escolha outra data de vencimento.",
        values: valoresDoFormulario(formData),
      };
    }
    if (isForeignKeyConstraintError(e)) {
      return {
        error: "Posto, fornecedor ou conta do plano de contas inválido.",
        values: valoresDoFormulario(formData),
      };
    }
    throw e;
  }

  revalidatePath(ROTA);
  redirect(destinoAposSalvar(formData));
}

// Despesa recorrente: o gerador (recorrencia.ts) recria, a cada visita à tela, as ocorrências que faltam depois
// da ÚLTIMA existente. Por isso excluir as últimas ocorrências as fazia voltar sozinhas, e não havia como
// encerrar uma série (nem desfazer uma série duplicada). Agora, se o que foi excluído era o final da série,
// a série é encerrada: o que sobrou deixa de ser recorrente e nada mais é gerado. Excluir uma ocorrência do
// meio não encerra nada.
async function encerrarRecorrenciaSeExcluiuAFinal(excluidas: { grupoRecorrenciaId: string | null; dataVencimento: Date }[]) {
  const maisRecente = new Map<string, Date>();
  for (const c of excluidas) {
    if (!c.grupoRecorrenciaId) continue;
    const atual = maisRecente.get(c.grupoRecorrenciaId);
    if (!atual || c.dataVencimento > atual) maisRecente.set(c.grupoRecorrenciaId, c.dataVencimento);
  }
  for (const [grupoRecorrenciaId, dataExcluida] of maisRecente) {
    const ultimaQueSobrou = await prisma.contaAPagar.findFirst({
      where: { grupoRecorrenciaId, recorrente: true },
      orderBy: { dataVencimento: "desc" },
      select: { dataVencimento: true },
    });
    if (ultimaQueSobrou && ultimaQueSobrou.dataVencimento < dataExcluida) {
      await prisma.contaAPagar.updateMany({ where: { grupoRecorrenciaId, recorrente: true }, data: { recorrente: false } });
    }
  }
}

// Exclui a conta e todas as próximas em aberto da mesma série (pagas nunca saem). Numa despesa recorrente isso
// encerra a repetição: sem desligar o que sobrou, o gerador (recorrencia.ts) recriaria as excluídas.
async function excluirEstaEAsProximas(id: string) {
  const conta = await prisma.contaAPagar.findFirst({ where: { id, paga: false } });
  if (!conta) redirect(`${ROTA}?erro=ja-paga`);
  const proximas = await buscarProximasDaSerie(conta);
  await prisma.$transaction([
    prisma.contaAPagar.deleteMany({ where: { id: { in: [conta.id, ...proximas.map((c) => c.id)] }, paga: false } }),
    ...(conta.grupoRecorrenciaId
      ? [prisma.contaAPagar.updateMany({ where: { grupoRecorrenciaId: conta.grupoRecorrenciaId, recorrente: true }, data: { recorrente: false } })]
      : []),
  ]);
}

export async function excluirContaAPagar(formData: FormData) {
  await exigirPermissao("CONTAS_A_PAGAR", "editar");
  const id = formData.get("id");
  if (typeof id !== "string") return;
  // Conta em série: a tela pergunta se exclui só esta ou também as próximas em aberto (ver botao-excluir-serie.tsx).
  if (formData.get("alcance") === "proximas") {
    await excluirEstaEAsProximas(id);
    revalidatePath(ROTA);
    return;
  }
  const antes = await prisma.contaAPagar.findFirst({
    where: { id, paga: false, recorrente: true },
    select: { grupoRecorrenciaId: true, dataVencimento: true },
  });
  // paga: false no filtro em vez de checar antes — contas já pagas ficam
  // travadas pra exclusão por aqui (desfaz o pagamento em Despesas Pagas
  // pra poder mexer de novo).
  const { count } = await prisma.contaAPagar.deleteMany({ where: { id, paga: false } });
  if (count === 0) {
    redirect(`${ROTA}?erro=ja-paga`);
  }
  if (antes) await encerrarRecorrenciaSeExcluiuAFinal([antes]);
  revalidatePath(ROTA);
}

export async function excluirContasEmMassa(formData: FormData) {
  await exigirPermissao("CONTAS_A_PAGAR", "editar");
  const ids = formData.getAll("ids").filter((v): v is string => typeof v === "string");
  if (ids.length === 0) return;
  const antes = await prisma.contaAPagar.findMany({
    where: { id: { in: ids }, paga: false, recorrente: true },
    select: { grupoRecorrenciaId: true, dataVencimento: true },
  });
  await prisma.contaAPagar.deleteMany({ where: { id: { in: ids }, paga: false } });
  if (antes.length > 0) await encerrarRecorrenciaSeExcluiuAFinal(antes);
  revalidatePath(ROTA);
}
