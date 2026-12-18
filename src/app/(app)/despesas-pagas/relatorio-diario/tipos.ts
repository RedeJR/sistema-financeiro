// Formato dos dados que a rota relatorio-diario/route.ts entrega ao botão "Salvar Despesas Diárias".

export type LinhaDiaria = {
  vencimento: string;
  pagamento: string;
  fornecedor: string;
  descricao: string;
  parcela: string;
  valor: number;
};

export type PlanoDiario = { grupo: string; plano: string; quantidade: number; total: number; linhas: LinhaDiaria[] };

export type ArquivoDiario = { posto: string; quantidade: number; total: number; planos: PlanoDiario[] };

export type RespostaDiaria = { de: string | null; ate: string | null; arquivos: ArquivoDiario[] };
