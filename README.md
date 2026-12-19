# Verificador de Seguidores IG (Extensão Chrome MV3)

Extensão para Google Chrome (Manifest V3, zero-build) que analisa seguidores e seguindo da sua conta no Instagram, **100% local no navegador**.

## Funcionalidades

- **Modo Híbrido de Coleta:**
  - **Coleta automática na aba do Instagram:** detecta sua conta logada em `instagram.com` e coleta seguidores e seguindo com pausas de segurança (modos **Seguro** e **Normal**), suporte a pausar/retomar/cancelar e proteção automática contra limite de requisições (HTTP 429).
  - **Importação oficial da Meta (risco zero):** suporte a arquivo `.zip`, `.json` soltos (`followers_1.json`, `followers_2.json`, `following.json` — formatos clássico e 2025/2026) e fallback `.html`.
- **Análise Somente Leitura:**
  - **Não seguem de volta**
  - **Você não segue de volta**
  - **Deixaram de seguir** (comparando com verificações anteriores)
  - **Mútuos**
  - **Novos seguidores**
  - **Ignorados (Whitelist)**
- **Side Panel + Dashboard:** funciona fixa no Painel Lateral ao lado da aba do Instagram, com botão para expandir em aba cheia. Clicar em **Abrir perfil** navega diretamente na aba do Instagram ao lado.
- **Histórico por `@conta`:** snapshots completos salvos localmente em IndexedDB com comparação entre datas, busca sem acentos, filtros (conta verificada / privada), ordenação e exportação/backup em **CSV** e **JSON**.
- **Tema Escuro e Claro:** visual moderno inspirado no dark mode do Instagram com botão de alternância para tema claro.

## Como instalar no Google Chrome

1. Abra o Chrome e acesse `chrome://extensions`.
2. Ative a opção **Modo do desenvolvedor** no canto superior direito.
3. Clique em **Carregar sem compactação** (*Load unpacked*).
4. Selecione a pasta `Verificador de seguidores`.
5. Fixe o ícone da extensão na barra do Chrome e clique nele para abrir o Painel Lateral.

## Como baixar os dados oficiais na Meta (Importação ZIP/JSON)

1. No Instagram, acesse **Configurações → Central de Contas**.
2. Vá em **Suas informações e permissões → Baixar suas informações**.
3. Selecione sua conta e marque **Seguidores e seguindo**.
4. Escolha o formato **JSON** e solicite o download.
5. Arraste o arquivo `.zip` gerado para o modal **Importar ZIP/JSON** na extensão.

## Privacidade

- Nenhum dado, token ou cookie sai do seu computador.
- Todo o histórico é guardado localmente no navegador (IndexedDB + `chrome.storage.local`).
- A extensão nunca segue nem deixa de seguir contas automaticamente.

## Executar testes automatizados

A suíte executa validações estáticas (manifesto, assinaturas PNG, conformidade CSP) e todos os testes unitários dos módulos ES diretamente no Google Chrome Headless:

```powershell
powershell -ExecutionPolicy Bypass -File scripts/run-tests.ps1
```
