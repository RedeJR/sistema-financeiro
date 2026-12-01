"use client";

import { useRef } from "react";
import { SubmitButton } from "@/components/ui/submit-button";

// "Excluir" de uma conta mensal/semanal/parcelada que tem próximas em aberto: em vez do "tem certeza?" simples,
// pergunta se é pra excluir só esta ou também as próximas.
export function BotaoExcluirSerie({
  id,
  acao,
  resumo,
  quantidade,
  ate,
  recorrente,
}: {
  id: string;
  acao: (formData: FormData) => Promise<void>;
  resumo: string;
  quantidade: number;
  ate: string;
  recorrente: boolean;
}) {
  const janela = useRef<HTMLDialogElement>(null);

  return (
    <>
      <button
        type="button"
        onClick={() => janela.current?.showModal()}
        className="rounded-md px-3 py-1.5 text-sm text-red-700 hover:bg-red-50 dark:text-red-400 dark:hover:bg-red-950/40"
      >
        Excluir
      </button>
      <dialog
        ref={janela}
        aria-label="Excluir conta a pagar"
        className="m-auto w-full max-w-md rounded-xl border border-black/10 bg-background p-5 text-left text-sm whitespace-normal text-foreground shadow-xl backdrop:bg-black/40 dark:border-white/15"
      >
        <p className="font-semibold">Excluir {resumo}?</p>
        <p className="mt-2">
          Deseja excluir as demais também? Há {quantidade} próxima{quantidade === 1 ? "" : "s"} em aberto, até {ate}.
        </p>
        <p className="mt-2 text-xs text-foreground/60">
          Essa ação não pode ser desfeita. Contas já pagas não são excluídas.
          {recorrente && " Excluindo também as próximas, a repetição é encerrada e não volta mais."}
        </p>
        <form action={acao} className="mt-4 flex flex-wrap gap-2">
          <input type="hidden" name="id" value={id} />
          <SubmitButton
            name="alcance"
            value="so-esta"
            pendingLabel="Excluindo..."
            className="rounded-lg border border-red-300 px-3 py-2 text-sm font-medium text-red-700 hover:bg-red-50 disabled:opacity-50 dark:border-red-900 dark:text-red-400 dark:hover:bg-red-950/40"
          >
            Excluir só esta
          </SubmitButton>
          <SubmitButton
            name="alcance"
            value="proximas"
            pendingLabel="Excluindo..."
            className="rounded-lg bg-red-700 px-3 py-2 text-sm font-semibold text-white hover:bg-red-800 disabled:opacity-50"
          >
            Excluir esta e as próximas {quantidade}
          </SubmitButton>
          <button
            type="button"
            onClick={() => janela.current?.close()}
            className="rounded-lg px-3 py-2 text-sm text-foreground/70 hover:bg-black/5 dark:hover:bg-white/10"
          >
            Cancelar
          </button>
        </form>
      </dialog>
    </>
  );
}
