pragma circom 2.1.6;
include "circomlib/circuits/poseidon.circom";
include "circomlib/circuits/comparators.circom";

// Public statement order: winner (output), commitment A, commitment B.
// Domain constant: ASCII "LEAN_LAB_AUCTION_V1" as a big-endian integer.
template AuctionWinner() {
    signal input commitA;
    signal input commitB;
    signal input bidA;
    signal input bidB;
    signal input saltA;
    signal input saltB;
    signal output winner;

    var domain = 1700889605346067183061311550196325120907105841;
    component a = Poseidon(3);
    component b = Poseidon(3);
    a.inputs[0] <== domain;
    a.inputs[1] <== bidA;
    a.inputs[2] <== saltA;
    b.inputs[0] <== domain;
    b.inputs[1] <== bidB;
    b.inputs[2] <== saltB;
    a.out === commitA;
    b.out === commitB;

    component rangeA = Num2Bits(32);
    component rangeB = Num2Bits(32);
    rangeA.in <== bidA;
    rangeB.in <== bidB;
    component compare = LessThan(32);
    compare.in[0] <== bidA;
    compare.in[1] <== bidB;
    // Bidder A wins ties. The comparison runs over range-checked uint32s.
    winner <== 1 + compare.out;
}
component main {public [commitA, commitB]} = AuctionWinner();
