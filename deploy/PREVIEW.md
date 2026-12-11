# Teste de voz entre redes, sem servidor pago

Este ambiente temporário usa Cloudflare Quick Tunnel para HTTPS e um provedor TURN para retransmitir áudio WebRTC. O túnel HTTP sozinho **não** retransmite o áudio. Frontend e API compartilham a mesma origem, com GitHub OAuth e cookies Secure/HttpOnly. O banco da prévia é separado do banco de desenvolvimento.

O computador e o Docker precisam permanecer ligados. A URL muda ao recriar o túnel. Isto é uma prévia para amigos convidados, não uma hospedagem de produção: não há SLA, domínio estável, backup automatizado ou executor público. A execução de código fica desativada; quadro, editor, conversa e voz permanecem disponíveis após configurar login e TURN.

## Preparação

Mantenha os repositórios irmãos `zuno` e `zuno-backend`. Crie `.env.preview` na raiz do backend (ignorado pelo Git):

```dotenv
PUBLIC_WEB_URL=
PREVIEW_DB_PASSWORD=
GITHUB_CLIENT_ID=
GITHUB_CLIENT_SECRET=
TURN_PROVIDER=metered
METERED_DOMAIN=SEU-APP.metered.live
METERED_CREDENTIAL_API_KEY=
METERED_CREDENTIAL_EXPIRES_AT=
```

Use uma senha aleatória de pelo menos 32 caracteres para o banco. Inicie somente frontend e túnel:

```powershell
docker compose --env-file .env.preview -f deploy/preview.compose.yaml up -d --build web proxy tunnel
docker compose --env-file .env.preview -f deploy/preview.compose.yaml logs tunnel
```

Copie a URL `https://…trycloudflare.com` dos logs para `PUBLIC_WEB_URL`. No [GitHub OAuth Apps](https://github.com/settings/applications/new), use essa URL como Homepage e acrescente `/auth/github/callback` no campo Redirect URI (ou Authorization callback URL). Não habilite wildcard ou device flow. Guarde Client ID e Client Secret apenas no arquivo local.

## TURN gratuito para validação

No [painel Metered](https://dashboard.metered.ca/), selecione o **Free Trial de 500 MB**, sem cartão, upgrade ou recarga automática. Confira o limite efetivamente exibido na conta; ofertas podem mudar. Crie uma credencial exclusiva para esta prévia. Em **Get credential → Show API Key**, copie a chave restrita à credencial para `METERED_CREDENTIAL_API_KEY`. Não use o segredo administrativo da conta.

Defina `METERED_CREDENTIAL_EXPIRES_AT` como um instante ISO UTC até 48 horas no futuro. Exemplo de como obter um valor para 24 horas: `(Get-Date).ToUniversalTime().AddHours(24).ToString('o')`. Esse campo limita a utilização **no Zuno**; ele não revoga uma credencial estática no provedor. A interface atual da Metered não oferece expiração nesse formulário. Remova/revogue a credencial no painel ao encerrar a prévia. Uma pessoa autenticada recebe as credenciais ICE para estabelecer a chamada e pode copiá-las: este modo compartilhado é restrito a testes controlados.

O backend obtém a lista ICE com timeout de 5 segundos, limite de 16 KB, sem redirecionamentos e sem devolver a chave API ao navegador. Há cache de 60 segundos e deduplicação de chamadas simultâneas. Falhas e expiração bloqueiam a entrada; não há fallback público para ligação direta. Sessões duram no máximo uma hora e exigem reentrada. Para uso público duradouro, prefira credenciais TURN efêmeras por usuário via `TURN_PROVIDER=coturn`/HMAC e monitore a cota de tráfego.

Após salvar as variáveis:

```powershell
./deploy/start-preview.ps1
```

Abra a URL HTTPS, faça login, crie uma sala e compartilhe **o convite da sala**. Cada amigo entra com sua própria conta GitHub e autoriza o microfone. Ambos entram no mesmo canal de voz. Teste um participante em Wi-Fi e outro em dados móveis, além de mute, saída/reentrada e reconexão. Se o túnel mudar, atualize a Homepage, callback e `PUBLIC_WEB_URL`, e recrie a API.

## Evidência de relay

Em desenvolvimento, `/dev/voice-check` cria dois participantes e envia áudio sintético: não grava seu microfone. O resultado deve mostrar bytes recebidos nos dois sentidos e rota `relay` para ambos quando `VOICE_RELAY_ONLY=true` ou Metered está ativo. A página retorna 404 em produção por padrão. Somente a prévia ativa `ENABLE_VOICE_CHECK=true` no frontend para repetir o teste com login OAuth real; todas as chamadas exigem sessão e continuam sujeitas às cotas. Nessa configuração o diagnóstico também exige rota `relay` nos dois clientes. Remova a variável ao encerrar a validação. Um teste em um único computador, mesmo forçando TURN, não substitui o teste de escuta com amigos em redes diferentes.

Para encerrar sem apagar o banco: `docker compose --env-file .env.preview -f deploy/preview.compose.yaml --profile authenticated down`. Revogue também a credencial TURN no painel. Não use `down -v` se quiser manter as salas.

Referências: [Quick Tunnels e limites](https://developers.cloudflare.com/tunnel/get-started/quick-tunnels/), [chave restrita da Metered](https://www.metered.ca/docs/turn-rest-api/get-credential/), [propagação das credenciais](https://www.metered.ca/docs/turn-server-service/creating-turn-credentials/).

## Validação realizada em 11/12/2026

- Frontend abriu pela URL HTTPS do Quick Tunnel, sem aviso de certificado.
- Metered: dois clientes WebRTC reais no mesmo navegador, ambos forçados a relay; receberam 1.448 e 1.559 bytes de áudio sintético, respectivamente. Mute, deafen, saída, reentrada e desconexão passaram. Não foi capturado áudio do microfone.
- 16 testes automatizados do backend passaram, incluindo validação/expiração do provedor, resposta inválida ou excessiva, cache e cancelamento durante consulta TURN.
- OpenRelay compartilhado foi testado e não transportou áudio nesta rede; não é oferecido como fallback silencioso.
- GitHub OAuth validado pelo usuário e callback concluído. Na prévia HTTPS autenticada, o diagnóstico recebeu 2.086 e 2.395 bytes de áudio, com rotas relay/relay e controles aprovados. O teste de escuta humana em dois dispositivos/redes diferentes ainda deve ser realizado pelos participantes.
