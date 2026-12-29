// strfry から起動される橋渡し。標準入出力と、管理アプリのソケットをつなぐだけ
import { connect } from 'node:net';

const sock = connect(process.argv[2]);
const quit = (e) => {
  if (e instanceof Error) console.error(`policy bridge: ${e.message}`);
  process.exit(1); // strfry はこの投稿を断り、次の投稿でもう一度起動する
};
sock.on('error', quit);
sock.on('close', quit);
process.stdin.on('end', quit);
process.stdin.pipe(sock);
sock.pipe(process.stdout);
