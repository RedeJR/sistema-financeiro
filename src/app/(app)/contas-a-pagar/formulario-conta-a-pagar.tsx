"use client";

import { useActionState, useState, useTransition } from "react";
import Link from "next/link";
import { SeletorBusca } from "@/components/ui/seletor-busca";
import { Campo } from "@/components/ui/campo";
import { ErroFormulario } from "@/components/ui/erro-formulario";
import { SubmitButton } from "@/components/ui/submit-button";
import { SeletorPlanoConta } from "@/components/ui/seletor-plano-conta";
import { useFormKey } from "@/hooks/use-form-key";
import { adicionarMeses } from "@/lib/datas";
import { formatarDocumento } from "@/lib/documento";
import { criarFornecedorRapido } from "./actions";
import type { ActionState } from "@/lib/form-state";

type Opcao = { id: string; nome: string };
type ContaComCodigo = { id: string; nome: string; codigo: string | null };
type GrupoComContas = { id: string; nome: string; contas: ContaComCodigo[] };
type Parcela = { vencimento: string; valor: string };

type Props = {
  action: (prev: ActionState, formData: FormData) => Promise<ActionState>;
  postos: Opcao[];
  fornecedores: Opcao[];
  grupos: GrupoComContas[];
  bancos: Opcao[];
  // postoId -> bancoId padrão do posto (ver src/lib/banco-padrao-posto.ts):
  // preenche sozinho ao escolher o posto num lançamento NOVO, e dá pra trocar na hora.
  bancoPadraoPorPosto?: Record<string, string>;
  // fornecedorId -> planoContaId mais usado historicamente por ele (ver
  // src/lib/sugestao-plano-conta.ts) — só some ao trocar de fornecedor num
  // lançamento NOVO (não mexe durante edição), e continua editável depois.
  sugestaoPlanoContaPorFornecedor?: Record<string, string>;
  // URL da lista de onde a usuária veio (com o filtro que já tinha aplicado)
  // — volta pra lá depois de salvar, em vez de cair na lista sem filtro
  // nenhum. Ver actions.ts (criarContaAPagar/atualizarContaAPagar).
  voltarPara?: string;
  modoEdicao?: boolean;
  // Só na edição de conta mensal/semanal/parcelada que tem próximas em aberto: troca o "Salvar" pela pergunta
  // se a alteração vale só pra esta ou também pras próximas.
  serie?: { quantidade: number; ate: string; semanal: boolean };
  valoresIniciais?: {
    postoId: string;
    fornecedorId: string;
    planoContaId: string;
    bancoPrevistoId?: string | null;
    dataEmissao: string;
    dataVencimento: string;
    numeroDocumento: string | null;
    valor: string;
    descricao: string | null;
    observacao: string | null;
  };
};

const campoSelect =
  "rounded-md border border-black/15 bg-transparent px-3 py-2 text-sm outline-none focus:border-foreground/40 dark:border-white/20";

// Índice igual ao de Date.getUTCDay() (0 = domingo ... 6 = sábado) — é o
// mesmo valor gravado em ContaAPagar.diasSemanaRecorrencia, ver
// recorrencia.ts.
const DIAS_SEMANA = [
  { valor: 0, rotulo: "Dom" },
  { valor: 1, rotulo: "Seg" },
  { valor: 2, rotulo: "Ter" },
  { valor: 3, rotulo: "Qua" },
  { valor: 4, rotulo: "Qui" },
  { valor: 5, rotulo: "Sex" },
  { valor: 6, rotulo: "Sáb" },
];

function paraDataInput(d: Date): string {
  return d.toISOString().slice(0, 10);
}

export function FormularioContaAPagar({
  action,
  postos,
  fornecedores: fornecedoresIniciais,
  grupos,
  bancos,
  bancoPadraoPorPosto = {},
  sugestaoPlanoContaPorFornecedor = {},
  voltarPara,
  modoEdicao = false,
  serie,
  valoresIniciais,
}: Props) {
  const [state, formAction] = useActionState<ActionState, FormData>(action, null);
  const formKey = useFormKey(state);
  const v = state?.values ?? valoresIniciais;

  // Fornecedor: lista local + cadastro rápido sem sair da tela.
  const [fornecedores, setFornecedores] = useState(fornecedoresIniciais);
  const [fornecedorSelecionado, setFornecedorSelecionado] = useState(v?.fornecedorId ?? "");
  // Sugestão de plano de contas ao trocar de fornecedor — só em lançamento
  // novo (ver comentário no tipo Props). undefined = "sem sugestão pra esse
  // fornecedor" ou "ainda não mexeu no campo", os dois tratados igual: não
  // força nada, deixa o valor atual do SeletorPlanoConta como está.
  const [planoContaSugerido, setPlanoContaSugerido] = useState<string | undefined>(undefined);
  const [bancoPrevisto, setBancoPrevisto] = useState(v?.bancoPrevistoId ?? "");

  function aoMudarFornecedor(novoFornecedorId: string) {
    setFornecedorSelecionado(novoFornecedorId);
    // Só atualiza (e força remontar o SeletorPlanoConta) quando existe
    // sugestão de verdade pro fornecedor novo — fornecedor sem histórico
    // não mexe no que já estava selecionado, nem limpa nada.
    const sugestao = sugestaoPlanoContaPorFornecedor[novoFornecedorId];
    if (!modoEdicao && sugestao) setPlanoContaSugerido(sugestao);
  }

  function aoMudarPosto(novoPostoId: string) {
    const bancoPadrao = bancoPadraoPorPosto[novoPostoId];
    if (!modoEdicao && bancoPadrao) setBancoPrevisto(bancoPadrao);
  }
  const [mostrarNovoFornecedor, setMostrarNovoFornecedor] = useState(false);
  const [novoNome, setNovoNome] = useState("");
  const [novoDocumento, setNovoDocumento] = useState("");
  const [erroFornecedor, setErroFornecedor] = useState<string | null>(null);
  const [criandoFornecedor, startTransition] = useTransition();

  function handleCriarFornecedor() {
    setErroFornecedor(null);
    startTransition(async () => {
      const resultado = await criarFornecedorRapido(novoNome, novoDocumento || null);
      if ("error" in resultado) {
        setErroFornecedor(resultado.error);
        return;
      }
      setFornecedores((atual) => [...atual, resultado].sort((a, b) => a.nome.localeCompare(b.nome)));
      setFornecedorSelecionado(resultado.id);
      setMostrarNovoFornecedor(false);
      setNovoNome("");
      setNovoDocumento("");
    });
  }

  // Parcelamento / recorrência (só no lançamento, não na edição de uma linha
  // já existente). Mensal, Semanal e Parcelado são mutuamente exclusivos —
  // cada checkbox desabilita os outros em vez de deixar marcar uma
  // combinação inválida e só avisar depois de tentar salvar (o servidor
  // ainda valida de novo, ver criarContaAPagar em actions.ts).
  const [frequencia, setFrequencia] = useState<"" | "MENSAL" | "SEMANAL">("");
  const [diasSemana, setDiasSemana] = useState<number[]>([]);
  const [parcelado, setParcelado] = useState(false);
  const [numeroParcelas, setNumeroParcelas] = useState(1);
  const [vencimentoSeed, setVencimentoSeed] = useState(v?.dataVencimento ?? "");
  const [valorSeed, setValorSeed] = useState(v?.valor ?? "");
  const [parcelas, setParcelas] = useState<Parcela[]>([]);

  function alternarFrequencia(valor: "MENSAL" | "SEMANAL") {
    setFrequencia((atual) => (atual === valor ? "" : valor));
  }

  function alternarDiaSemana(dia: number) {
    setDiasSemana((atual) => (atual.includes(dia) ? atual.filter((d) => d !== dia) : [...atual, dia].sort()));
  }

  function alternarParcelado() {
    const novo = !parcelado;
    setParcelado(novo);
    setNumeroParcelas(novo ? Math.max(2, numeroParcelas) : 1);
  }

  function regenerarParcelas(n: number) {
    if (!vencimentoSeed) return;
    const base = new Date(`${vencimentoSeed}T00:00:00.000Z`);
    setParcelas((atual) =>
      Array.from({ length: n }, (_, i) => atual[i] ?? { vencimento: paraDataInput(adicionarMeses(base, i)), valor: valorSeed })
    );
  }

  // Ignora o que já estava preenchido — usado no botão "Recalcular", que é
  // uma ação explícita de "descarta meus ajustes e usa os valores do topo".
  function recalcularTudo() {
    if (!vencimentoSeed) return;
    const base = new Date(`${vencimentoSeed}T00:00:00.000Z`);
    setParcelas(
      Array.from({ length: numeroParcelas }, (_, i) => ({
        vencimento: paraDataInput(adicionarMeses(base, i)),
        valor: valorSeed,
      }))
    );
  }

  // Gera a grade automaticamente quando o número de parcelas muda, sem
  // sobrescrever o que a usuária já ajustou em cada linha. Ajusta durante o
  // render (comparando com o valor anterior) em vez de useEffect — é o
  // padrão recomendado pelo React pra "reagir a uma mudança", e evita uma
  // renderização extra. Mesma ideia do hook useFormKey.
  const [numeroParcelasAnterior, setNumeroParcelasAnterior] = useState(numeroParcelas);
  if (numeroParcelas !== numeroParcelasAnterior) {
    setNumeroParcelasAnterior(numeroParcelas);
    if (numeroParcelas > 1) regenerarParcelas(numeroParcelas);
  }

  function atualizarParcela(i: number, campo: keyof Parcela, valor: string) {
    setParcelas((atual) => atual.map((p, idx) => (idx === i ? { ...p, [campo]: valor } : p)));
  }

  const mostrarGradeParcelas = !modoEdicao && parcelado && numeroParcelas > 1;

  return (
    <form key={formKey} action={formAction} className="max-w-2xl space-y-4">
      {voltarPara && <input type="hidden" name="voltarPara" value={voltarPara} />}
      <div className="grid gap-4 sm:grid-cols-2">
        <div className="flex flex-col gap-1">
          <label htmlFor="postoId" className="text-sm font-medium text-foreground/80">
            Posto
          </label>
          <select
            id="postoId"
            name="postoId"
            defaultValue={v?.postoId ?? ""}
            onChange={(e) => aoMudarPosto(e.target.value)}
            className={campoSelect}
            required
          >
            <option value="" disabled>
              Escolha um posto
            </option>
            {postos.map((p) => (
              <option key={p.id} value={p.id}>
                {p.nome}
              </option>
            ))}
          </select>
        </div>

        <div className="flex flex-col gap-1">
          <div className="flex items-center justify-between">
            <label htmlFor="fornecedorId" className="text-sm font-medium text-foreground/80">
              Fornecedor
            </label>
            <button
              type="button"
              onClick={() => setMostrarNovoFornecedor((s) => !s)}
              className="text-xs text-foreground/60 underline"
            >
              {mostrarNovoFornecedor ? "Cancelar" : "+ Novo fornecedor"}
            </button>
          </div>
          <SeletorBusca
            id="fornecedorId"
            nome="fornecedorId"
            itens={fornecedores}
            valor={fornecedorSelecionado}
            onChange={aoMudarFornecedor}
            placeholder="Digite pra buscar o fornecedor..."
            required
          />
          {mostrarNovoFornecedor && (
            <div className="mt-1 space-y-2 rounded-md border border-black/10 p-3 dark:border-white/15">
              <input
                placeholder="Nome do fornecedor"
                value={novoNome}
                onChange={(e) => setNovoNome(e.target.value)}
                className={`${campoSelect} w-full`}
              />
              <input
                placeholder="CNPJ ou CPF (opcional)"
                value={novoDocumento}
                onChange={(e) => setNovoDocumento(formatarDocumento(e.target.value))}
                className={`${campoSelect} w-full`}
              />
              {erroFornecedor && <p className="text-xs text-red-600 dark:text-red-400">{erroFornecedor}</p>}
              <button
                type="button"
                disabled={criandoFornecedor}
                onClick={handleCriarFornecedor}
                className="rounded-md bg-blue-700 px-3 py-1.5 text-xs font-semibold text-white hover:bg-blue-800 disabled:opacity-50"
              >
                {criandoFornecedor ? "Salvando..." : "Adicionar fornecedor"}
              </button>
            </div>
          )}
        </div>
      </div>

      {/* key força remontar (e reaplicar valorInicial) só quando a sugestão
          muda de verdade — trocar pra um fornecedor sem sugestão, ou pro
          mesmo plano de contas sugerido, não mexe no que já estava
          selecionado. */}
      <SeletorPlanoConta
        key={planoContaSugerido ?? "sem-sugestao"}
        grupos={grupos}
        valorInicial={planoContaSugerido ?? v?.planoContaId}
      />

      <div className="flex flex-col gap-1">
        <label htmlFor="bancoPrevistoId" className="text-sm font-medium text-foreground/80">
          Banco de pagamento (opcional)
        </label>
        <select
          id="bancoPrevistoId"
          name="bancoPrevistoId"
          value={bancoPrevisto}
          onChange={(e) => setBancoPrevisto(e.target.value)}
          className={campoSelect}
        >
          <option value="">Sem banco definido</option>
          {bancos.map((b) => (
            <option key={b.id} value={b.id}>
              {b.nome}
            </option>
          ))}
        </select>
        <p className="text-xs text-foreground/50">
          Já vem preenchido com o banco padrão do posto (Sinergia = Stone, Lago = Itaú, Aveiro e Guaipá = Banco do Brasil, demais = Bradesco) — troque aqui se for diferente. Na
          Conferência Diária, vale como banco do pagamento se você não escolher outro.
        </p>
      </div>

      <div className="grid gap-4 sm:grid-cols-2">
        <Campo
          label="Data de emissão"
          name="dataEmissao"
          type="date"
          required
          defaultValue={v?.dataEmissao}
        />
        <Campo
          label={mostrarGradeParcelas ? "Vencimento da 1ª parcela" : "Data de vencimento"}
          name={mostrarGradeParcelas ? undefined : "dataVencimento"}
          type="date"
          required
          value={vencimentoSeed}
          onChange={(e) => setVencimentoSeed(e.target.value)}
        />
      </div>

      <div className="grid gap-4 sm:grid-cols-2">
        <Campo
          label={mostrarGradeParcelas ? "Valor (padrão das parcelas)" : "Valor"}
          name={mostrarGradeParcelas ? undefined : "valor"}
          required
          value={valorSeed}
          onChange={(e) => setValorSeed(e.target.value)}
          placeholder="0,00"
          inputMode="decimal"
        />
        <Campo
          label="Número do documento (opcional)"
          name="numeroDocumento"
          defaultValue={v?.numeroDocumento ?? undefined}
        />
      </div>

      <Campo label="Descrição (opcional)" name="descricao" defaultValue={v?.descricao ?? undefined} />

      <div className="flex flex-col gap-1">
        <Campo
          label="Observação (opcional)"
          name="observacao"
          defaultValue={v?.observacao ?? undefined}
          placeholder="Ex: dados bancários, desconto/acréscimo combinado, senha do boleto..."
        />
        <p className="text-xs text-foreground/50">
          Informação de apoio pra quem for pagar — não aparece na listagem, só editando aqui. Some como
          comentário (passa o mouse pra ver) na Conferência Diária.
        </p>
      </div>

      {!modoEdicao && (
        <div className="space-y-4 rounded-lg border border-black/10 p-4 dark:border-white/15">
          <input type="hidden" name="frequenciaRecorrencia" value={frequencia} />
          {diasSemana.map((dia) => (
            <input key={dia} type="hidden" name="diasSemana" value={dia} />
          ))}

          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-2">
              <p className="text-sm font-medium text-foreground/80">Recorrência</p>

              <div className="flex items-center gap-2">
                <input
                  id="freqMensal"
                  type="checkbox"
                  checked={frequencia === "MENSAL"}
                  disabled={parcelado}
                  onChange={() => alternarFrequencia("MENSAL")}
                />
                <label htmlFor="freqMensal" className="text-sm">
                  Mensal <span className="text-foreground/50">(relança todo mês, até o fim do ano)</span>
                </label>
              </div>

              <div className="flex items-center gap-2">
                <input
                  id="freqSemanal"
                  type="checkbox"
                  checked={frequencia === "SEMANAL"}
                  disabled={parcelado}
                  onChange={() => alternarFrequencia("SEMANAL")}
                />
                <label htmlFor="freqSemanal" className="text-sm">
                  Semanal
                </label>
              </div>

              {frequencia === "SEMANAL" && (
                <div className="ml-6 flex flex-wrap gap-2 rounded-md border border-black/10 p-2 dark:border-white/15">
                  {DIAS_SEMANA.map((dia) => (
                    <label
                      key={dia.valor}
                      className="flex items-center gap-1 rounded px-1.5 py-0.5 text-xs has-checked:bg-foreground has-checked:text-background"
                    >
                      <input
                        type="checkbox"
                        className="sr-only"
                        checked={diasSemana.includes(dia.valor)}
                        onChange={() => alternarDiaSemana(dia.valor)}
                      />
                      {dia.rotulo}
                    </label>
                  ))}
                </div>
              )}
            </div>

            <div className="space-y-2">
              <div className="flex items-center gap-2">
                <input
                  id="parcelado"
                  type="checkbox"
                  checked={parcelado}
                  disabled={frequencia !== ""}
                  onChange={alternarParcelado}
                />
                <label htmlFor="parcelado" className="text-sm font-medium text-foreground/80">
                  Parcelado
                </label>
              </div>

              {parcelado && (
                <Campo
                  label="Número de parcelas"
                  name="numeroParcelas"
                  type="number"
                  value={numeroParcelas}
                  onChange={(e) => setNumeroParcelas(Math.max(2, Math.min(60, Number(e.target.value) || 2)))}
                  min={2}
                  max={60}
                />
              )}
            </div>
          </div>

          {mostrarGradeParcelas && (
            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <p className="text-sm font-medium text-foreground/80">Parcelas (ajuste vencimento e valor se precisar)</p>
                <button
                  type="button"
                  onClick={recalcularTudo}
                  className="text-xs text-foreground/60 underline"
                >
                  Recalcular a partir dos valores acima
                </button>
              </div>
              <div className="overflow-x-auto rounded-lg border border-black/10 dark:border-white/15">
                <table className="w-full text-sm">
                  <thead className="bg-black/5 dark:bg-white/5">
                    <tr>
                      <th className="px-3 py-2 text-left font-medium">Parcela</th>
                      <th className="px-3 py-2 text-left font-medium">Vencimento</th>
                      <th className="px-3 py-2 text-left font-medium">Valor</th>
                    </tr>
                  </thead>
                  <tbody>
                    {parcelas.map((p, i) => (
                      <tr key={i} className="border-t border-black/5 dark:border-white/10">
                        <td className="px-3 py-2 text-foreground/60">
                          {i + 1}/{numeroParcelas}
                        </td>
                        <td className="px-3 py-2">
                          <input
                            type="date"
                            name="parcelaVencimento"
                            value={p.vencimento}
                            onChange={(e) => atualizarParcela(i, "vencimento", e.target.value)}
                            required
                            className={campoSelect}
                          />
                        </td>
                        <td className="px-3 py-2">
                          <input
                            name="parcelaValor"
                            value={p.valor}
                            onChange={(e) => atualizarParcela(i, "valor", e.target.value)}
                            required
                            inputMode="decimal"
                            className={campoSelect}
                          />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          <p className="text-xs text-foreground/50">
            Recorrência e parcelamento são exclusivos — marcar um desmarca a
            possibilidade do outro. Parcelado gera todas as parcelas de uma
            vez, já com vencimento sugerido no mesmo dia dos meses seguintes
            — dá pra ajustar cada uma antes de salvar.
          </p>
        </div>
      )}

      <ErroFormulario mensagem={state?.error} />
      {serie && (
        <div className="rounded-lg border border-blue-700/30 bg-blue-700/5 px-4 py-3 text-sm">
          <p className="font-medium">
            Deseja alterar as demais também? Há {serie.quantidade} próxima{serie.quantidade === 1 ? "" : "s"} em aberto, até{" "}
            {serie.ate.split("-").reverse().join("/")}.
          </p>
          <p className="mt-1 text-xs text-foreground/60">
            Só o que você mudar aqui é copiado pras próximas. Parcela escrita na descrição (ex: 26/36) é renumerada em cada uma.
            {serie.semanal
              ? " Nesta despesa semanal, a mudança de data vale só pra esta."
              : " Se mudar o vencimento, as próximas passam pro mesmo dia, cada uma no seu mês."}{" "}
            Contas já pagas não mudam.
          </p>
        </div>
      )}
      <div className="flex flex-wrap gap-2">
        {serie ? (
          <>
            {/* O primeiro botão é o do Enter: o mais seguro (só esta). */}
            <SubmitButton name="alcance" value="so-esta">
              Salvar só esta
            </SubmitButton>
            <SubmitButton name="alcance" value="proximas">
              Salvar esta e as próximas {serie.quantidade}
            </SubmitButton>
          </>
        ) : (
          <SubmitButton>Salvar</SubmitButton>
        )}
        <Link
          href={voltarPara || "/contas-a-pagar"}
          className="rounded-md px-4 py-2 text-sm text-foreground/70 hover:bg-black/5 dark:hover:bg-white/10"
        >
          Cancelar
        </Link>
      </div>
    </form>
  );
}
