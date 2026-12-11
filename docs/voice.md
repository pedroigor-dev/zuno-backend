# Voz no Studio

Áudio WebRTC em malha, até seis conexões por canal. Cada bancada tem `lounge` (Sala de estar) e `focus` (Foco & companhia). Socket.IO transporta apenas sinalização; áudio não passa pelo processo NestJS e não é gravado pelo Zuno.

Conta e convite são exigidos pelo gateway. O servidor verifica canal, sala, socket de origem e época de entrada dos dois participantes em cada sinal; limita tamanho, frequência e tipo de mídia. Sair/desconectar remove a presença. Logout/expiração de conta desconecta o socket em até 30 segundos. Credenciais TURN e sessões de voz duram até uma hora; depois é necessário entrar novamente.

## Local

`docker compose up -d --build api` ativa a sinalização. Localhost permite microfone sem HTTPS; acesso por IP de rede exige HTTPS confiável. `STUN_URLS` usa o servidor listado no exemplo oficial WebRTC; configure uma alternativa ou deixe vazio para testes locais. O navegador só abre o microfone após clicar em entrar.

## Publicação

- HTTPS no frontend/API, mesma política de cookie da autenticação existente.
- `VOICE_ENABLED=true`, `TURN_URLS` e `TURN_SECRET` aleatório (32+ caracteres).
- Um serviço TURN acessível pela internet com autenticação REST/HMAC, como coturn (`use-auth-secret`, mesmo `static-auth-secret`, realm próprio). Configurar TLS válido, faixa UDP, firewall, limites de tráfego e alocações por usuário. Não colocar o segredo no frontend, Git ou URL.
- Em modo público, a API recusa entrada sem TURN e o navegador usa `iceTransportPolicy=relay`. Isso também evita expor endereços diretos de participantes uns aos outros. No desenvolvimento, a política `all` permite conexão direta.
- Sinalização/presença são locais a **uma instância da API**. Não escalar para múltiplas réplicas sem coordenação de presença e limites. Para grupos maiores, migrar a mídia para SFU (por exemplo, LiveKit).

Esta mudança não contrata nem publica um servidor TURN. O relay precisa ser provisionado e testado entre redes antes de disponibilizar voz publicamente.

Referências: [WebRTC TURN](https://webrtc.org/getting-started/turn-server), [MDN sinalização](https://developer.mozilla.org/en-US/docs/Web/API/WebRTC_API/Signaling_and_video_calling), [Socket.IO rooms](https://socket.io/docs/v4/rooms/).
