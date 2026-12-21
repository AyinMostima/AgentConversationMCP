# The far end of the pretended "ssh -R": pairs who calls the port given with a connection that the
# near end (ssh.mjs) holds ready on a second port, which is printed. Ends with its standard input.
import os, queue, socket, sys, threading

ready = queue.Queue()


def listen(port):
    s = socket.socket()
    s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    s.bind(('127.0.0.1', port))
    s.listen(8)
    return s


def pump(a, b):
    try:
        while data := a.recv(65536):
            b.sendall(data)
    except OSError:
        pass
    for one in (a, b):
        try:
            one.shutdown(socket.SHUT_RDWR)
        except OSError:
            pass


def serve(caller):
    other = ready.get()
    threading.Thread(target=pump, args=(caller, other), daemon=True).start()
    threading.Thread(target=pump, args=(other, caller), daemon=True).start()


def accept(server, take):
    while True:
        take(server.accept()[0])


callers, control = listen(int(sys.argv[1])), listen(0)
threading.Thread(target=accept, args=(control, ready.put), daemon=True).start()
threading.Thread(target=accept, args=(callers, serve), daemon=True).start()
print(control.getsockname()[1], flush=True)
sys.stdin.read()
os._exit(0)
