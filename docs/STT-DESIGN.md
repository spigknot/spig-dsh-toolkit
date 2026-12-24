# Spig STT — ditado ao vivo no composer

Componente `stt` (9º, `defaultEnabled:true`): um microfone à direita do clipe escreve na caixa de texto enquanto a pessoa fala. Configuração em **Settings → Spig Toolkit → Spig STT**.

## Caminho dos dados

```text
aparelho que abriu o DSH                       host do DSH
  microfone → PCM16 16 kHz                       cofre `credentials` (API keys)
  botão ── POST /api/spig-stt.ticket ─────────→  emite credencial da conexão
  WebSocket ⇄ provedor (áudio e texto)
  texto → rascunho do composer
```

O áudio nunca passa pelo host, exceto no Nemotron local (abaixo). O microfone é sempre o do navegador que mostra a página. Como o host escolhe o provedor no ticket, todos os aparelhos seguem a mesma seleção sem sincronizar estado.

## Autenticação sem headers

Navegadores não enviam headers em `new WebSocket()`. Os formatos abaixo substituem os headers do relatório do SIG Android:

| Provedor | O que o aparelho recebe | Onde vai |
|---|---|---|
| Deepgram | token de 60 s (`/v1/auth/grant`); a própria chave se ela não tiver permissão Member | subprotocolo `bearer` / `token` |
| AssemblyAI | token de 60 s (`/v3/token`) | `?token=` |
| ElevenLabs | token de uso único (`single-use-token/realtime_scribe`) | `?token=` |
| xAI | token de 60 s (`/v1/realtime/client_secrets`) | subprotocolo `xai-client-secret.` |
| Alibaba | token de 60 s (`/api/v1/tokens`) | `?api_key=` (não documentado; confirmado por sondagem em 24/12/2026) |
| Meta Muse | a própria chave | 1º frame, `authorization.accessToken` |
| Gemini | a própria chave | `?key=` |

As rotas `spig-stt.*` são só do dono (`browserPeer`), com `cache-control: no-store`. A chave salva nunca volta para a tela: só a máscara do cofre. Erros não incluem o corpo da resposta do provedor nem a URL.

## Nemotron local

Servidor na rede (`http://servidor:8100` por padrão; o endereço fica na aba e, vazio, esconde o provedor). Não usa API key. Ele fala HTTP sem CORS, e uma página HTTPS não pode chamá-lo; por isso é o único provedor cujo áudio passa pelo host, em `POST /api/spig-stt.transcribe`, sem ser gravado.

- Contrato: `POST /v1/audio/transcriptions`, multipart `file` (WAV) e `language` (omitido em multilíngue). `model` nunca é enviado.
- **Rascunhos:** a janela aberta é transcrita de novo a cada 1 s ou mais de áudio novo. Só um pedido por vez: o servidor leva de 1 a 4 s, e cancelar o anterior a cada segundo não deixaria nenhum rascunho terminar.
- **Final refinado:** ao fechar 30 s, ou ao parar, a janela inteira é transcrita e substitui o rascunho. O corte é no ponto mais silencioso dos últimos 5 s, para não partir palavras.
- Não há passe único sobre o áudio inteiro: em 24/12/2026 o servidor devolveu só cerca de 60% do texto de um áudio de 3,4 min.
- O pedido final é repetido uma vez; se falhar de novo, o rascunho fica no texto e o erro aparece.

## Requisito: HTTPS fora do localhost

`getUserMedia` só existe em contexto seguro. `http://127.0.0.1` e o app desktop funcionam; `http://<nome-na-rede>` não. Nesse caso o botão explica o motivo. Pela tailnet, o acesso é `tailscale serve --https=443` apontado para a ponte do supervisor (porta 3080), que precisa aceitar origem HTTPS.

## Sessão

- A captura começa no clique (exigência do iOS) e fica em fila até o provedor confirmar a sessão; Muse não aceita áudio atrasado e descarta a fila.
- Queda depois de pronta: até 7 tentativas (500 ms → 7 s), com ticket novo e até 8 s de áudio guardado. Falha antes de ficar pronta encerra com erro, sem repetir.
- Gemini renova a sessão após 540 s, na próxima frase finalizada, ou ao receber `goAway`.
- Parar envia o resto do áudio e o frame de fim, e espera as últimas palavras (3 s sem texto, teto de 10 s).
- Enviar a mensagem, trocar de sessão ou desligar o componente encerra na hora. Esconder a página para a gravação e finaliza o texto.

## Escrita no composer

Só `inputActions.captureInsertion/insertText`, a API pública do slot. O texto provisório ocupa um trecho próprio, substituído a cada atualização. Edição fora do trecho apenas o desloca; edição dentro dele entrega o texto ao usuário, e só entram as palavras reconhecidas depois.

## Fora do escopo

Granite, diarização, timestamps e palavras-chave.
