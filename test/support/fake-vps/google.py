# A proxy that answers for Google itself: opens the encryption with the certificate given, keeps the
# access each request came with, and refuses it as Drive would.
#   google.py CERT KEY LOG   prints its port; ends with its standard input.
import os, re, socket, ssl, sys, threading

cert, key, log = sys.argv[1:4]
context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
context.load_cert_chain(cert, key)
BODY = b'{"error":{"code":403,"message":"not here","errors":[{"reason":"insufficientPermissions","message":"not here"}]}}'


def head(s):
    data = b''
    while b'\r\n\r\n' not in data:
        more = s.recv(4096)
        if not more:
            break
        data += more
    return data.decode('latin1')


def serve(s):
    try:
        head(s)
        s.sendall(b'HTTP/1.1 200 Connection established\r\n\r\n')
        t = context.wrap_socket(s, server_side=True)
        found = re.search(r'authorization: Bearer (\S+)', head(t), re.I)
        with open(log, 'a') as f:
            f.write((found.group(1) if found else 'none') + '\n')
        t.sendall(b'HTTP/1.1 403 Forbidden\r\nContent-Type: application/json\r\nConnection: close\r\nContent-Length: %d\r\n\r\n' % len(BODY) + BODY)
        t.close()
    except OSError:
        pass


server = socket.socket()
server.bind(('127.0.0.1', 0))
server.listen(16)
print(server.getsockname()[1], flush=True)


def loop():
    while True:
        threading.Thread(target=serve, args=(server.accept()[0],), daemon=True).start()


threading.Thread(target=loop, daemon=True).start()
sys.stdin.read()
os._exit(0)
