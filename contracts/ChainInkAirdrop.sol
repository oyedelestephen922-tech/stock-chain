// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

/**
 * @title ChainInkAirdrop
 * @notice Merkle-claim airdrops of the ChainInk token on Ink, in rounds.
 *
 *  - The token is set once by the owner after it launches, and can never be changed.
 *  - The owner starts a round with `createRound(root, total, deadline)`. The `total` is pulled from the
 *    owner into this contract in the same transaction, so a round is always fully funded.
 *  - A round's list (its Merkle root), size and deadline can never be changed after it starts.
 *  - Each listed wallet claims its own amount once, with a proof, until the deadline. Anyone may submit
 *    the claim for a wallet; the tokens always go to that wallet.
 *  - After the deadline, the owner can take back only what is unclaimed in that round. Tokens of a live
 *    round cannot be touched by anyone, the owner included.
 *  - Leaves are keccak256(bytes.concat(keccak256(abi.encode(account, amount)))), the OpenZeppelin
 *    StandardMerkleTree format, so lists built with the OpenZeppelin merkle-tree library verify here.
 */

interface IERC20 {
    function transfer(address to, uint256 amount) external returns (bool);
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
    function balanceOf(address account) external view returns (uint256);
}

contract ChainInkAirdrop {
    struct Round {
        bytes32 root;
        uint128 total;      // tokens put in
        uint128 claimed;    // tokens claimed so far
        uint64 deadline;    // claims allowed while block.timestamp <= deadline
        bool reclaimed;     // unclaimed tokens returned to the owner
    }

    uint64 public constant MIN_DURATION = 1 days;
    uint64 public constant MAX_DURATION = 365 days;

    address public token;              // set once
    address public owner;
    address public pendingOwner;

    Round[] internal _rounds;
    mapping(uint256 => mapping(address => bool)) public hasClaimed;

    uint256 private _lock = 1;

    event TokenSet(address indexed token);
    event RoundCreated(uint256 indexed round, bytes32 root, uint256 total, uint64 deadline);
    event Claimed(uint256 indexed round, address indexed account, uint256 amount);
    event Reclaimed(uint256 indexed round, address indexed to, uint256 amount);
    event OwnershipTransferStarted(address indexed from, address indexed to);
    event OwnershipTransferred(address indexed from, address indexed to);

    error NotOwner();
    error Reentrancy();
    error BadParam();
    error NoRound();
    error RoundOver();
    error RoundLive();
    error AlreadyClaimed();
    error BadProof();
    error AlreadyReclaimed();
    error TransferFailed();
    error AlreadySet();
    error NotReady();

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    modifier nonReentrant() {
        if (_lock != 1) revert Reentrancy();
        _lock = 2;
        _;
        _lock = 1;
    }

    constructor(address owner_) {
        if (owner_ == address(0)) revert BadParam();
        owner = owner_;
        emit OwnershipTransferred(address(0), owner_);
    }

    // ─── Owner ────────────────────────────────────────────────────────────────

    /// @notice One-time: the token this airdrop hands out. Set after it launches; can never change.
    function setToken(address token_) external onlyOwner {
        if (token != address(0)) revert AlreadySet();
        if (token_ == address(0) || token_.code.length == 0) revert BadParam();
        token = token_;
        emit TokenSet(token_);
    }

    /// @notice Start a round. Approve this contract for `total` first; the tokens move in now.
    function createRound(bytes32 root, uint256 total, uint64 deadline) external onlyOwner nonReentrant returns (uint256 id) {
        if (token == address(0)) revert NotReady();
        if (root == bytes32(0) || total == 0 || total > type(uint128).max) revert BadParam();
        if (deadline < block.timestamp + MIN_DURATION || deadline > block.timestamp + MAX_DURATION) revert BadParam();
        uint256 before = IERC20(token).balanceOf(address(this));
        _call(abi.encodeWithSelector(IERC20.transferFrom.selector, msg.sender, address(this), total));
        if (IERC20(token).balanceOf(address(this)) - before != total) revert TransferFailed(); // no fee-on-transfer
        id = _rounds.length;
        _rounds.push(Round({root: root, total: uint128(total), claimed: 0, deadline: deadline, reclaimed: false}));
        emit RoundCreated(id, root, total, deadline);
    }

    /// @notice After a round's deadline, return its unclaimed tokens to `to`.
    function reclaim(uint256 id, address to) external onlyOwner nonReentrant returns (uint256 amount) {
        Round storage r = _round(id);
        if (block.timestamp <= r.deadline) revert RoundLive();
        if (r.reclaimed) revert AlreadyReclaimed();
        if (to == address(0)) revert BadParam();
        r.reclaimed = true;
        amount = uint256(r.total) - uint256(r.claimed);
        if (amount > 0) _call(abi.encodeWithSelector(IERC20.transfer.selector, to, amount));
        emit Reclaimed(id, to, amount);
    }

    function transferOwnership(address to) external onlyOwner {
        pendingOwner = to;
        emit OwnershipTransferStarted(owner, to);
    }

    function acceptOwnership() external {
        if (msg.sender != pendingOwner) revert NotOwner();
        emit OwnershipTransferred(owner, msg.sender);
        owner = msg.sender;
        pendingOwner = address(0);
    }

    // ─── Claims ───────────────────────────────────────────────────────────────

    /// @notice Claim `amount` for `account` in round `id`. Anyone may submit; tokens go to `account`.
    function claim(uint256 id, address account, uint256 amount, bytes32[] calldata proof) external nonReentrant {
        Round storage r = _round(id);
        if (block.timestamp > r.deadline || r.reclaimed) revert RoundOver();
        if (hasClaimed[id][account]) revert AlreadyClaimed();
        if (!_verify(proof, r.root, leaf(account, amount))) revert BadProof();
        // A round can never pay out more than was put into it, so rounds can't eat into each other.
        if (amount == 0 || amount > uint256(r.total) - uint256(r.claimed)) revert BadParam();
        hasClaimed[id][account] = true;
        r.claimed += uint128(amount);
        _call(abi.encodeWithSelector(IERC20.transfer.selector, account, amount));
        emit Claimed(id, account, amount);
    }

    // ─── Views ────────────────────────────────────────────────────────────────

    function roundCount() external view returns (uint256) {
        return _rounds.length;
    }

    function rounds(uint256 id) external view returns (Round memory) {
        return _round(id);
    }

    function canClaim(uint256 id, address account, uint256 amount, bytes32[] calldata proof) external view returns (bool) {
        if (id >= _rounds.length) return false;
        Round storage r = _rounds[id];
        return block.timestamp <= r.deadline && !r.reclaimed && !hasClaimed[id][account] && _verify(proof, r.root, leaf(account, amount));
    }

    function leaf(address account, uint256 amount) public pure returns (bytes32) {
        return keccak256(bytes.concat(keccak256(abi.encode(account, amount))));
    }

    // ─── Internals ────────────────────────────────────────────────────────────

    function _round(uint256 id) internal view returns (Round storage) {
        if (id >= _rounds.length) revert NoRound();
        return _rounds[id];
    }

    /// @dev Sorted-pair Merkle proof (same as OpenZeppelin MerkleProof.verify).
    function _verify(bytes32[] calldata proof, bytes32 root, bytes32 node) internal pure returns (bool) {
        for (uint256 i = 0; i < proof.length; i++) {
            bytes32 p = proof[i];
            node = node < p ? keccak256(abi.encodePacked(node, p)) : keccak256(abi.encodePacked(p, node));
        }
        return node == root;
    }

    function _call(bytes memory data) private {
        (bool ok, bytes memory ret) = token.call(data);
        if (!ok || (ret.length != 0 && !abi.decode(ret, (bool)))) revert TransferFailed();
    }
}
